//! Copy tables (structure and/or data) between two live sessions or to a SQL file.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::Instant;

use anyhow::{bail, Context, Result};
use hex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::ddl::create_table_sql;
use crate::model::*;
use crate::session::Session;
use crate::sql::{quote_cell, quote_ident, quote_qualified, quote_string, split_statements};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ObjectNameCase {
    None,
    Lower,
    Upper,
}

impl Default for ObjectNameCase {
    fn default() -> Self {
        Self::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferOptions {
    #[serde(default = "default_true")]
    pub include_indexes: bool,
    #[serde(default = "default_true")]
    pub include_foreign_keys: bool,
    #[serde(default = "default_true")]
    pub include_checks: bool,
    #[serde(default = "default_true")]
    pub include_engine: bool,
    #[serde(default = "default_true")]
    pub include_charset: bool,
    #[serde(default = "default_true")]
    pub include_auto_increment: bool,
    #[serde(default)]
    pub include_other_table_options: bool,
    #[serde(default = "default_true")]
    pub include_triggers: bool,
    #[serde(default)]
    pub convert_object_name: ObjectNameCase,

    #[serde(default)]
    pub lock_target_tables: bool,
    #[serde(default = "default_true")]
    pub use_transaction: bool,
    #[serde(default = "default_true")]
    pub use_complete_insert: bool,
    #[serde(default = "default_true")]
    pub use_extended_insert: bool,
    #[serde(default = "default_max_stmt_kb")]
    pub max_statement_size_kb: usize,
    #[serde(default)]
    pub use_delayed_insert: bool,
    #[serde(default)]
    pub use_ignore_insert: bool,
    #[serde(default)]
    pub use_replace_insert: bool,
    #[serde(default = "default_true")]
    pub use_hex_blob: bool,

    #[serde(default)]
    pub continue_on_error: bool,
    #[serde(default)]
    pub lock_source_tables: bool,
    #[serde(default = "default_true")]
    pub create_target_database: bool,
    #[serde(default)]
    pub use_show_create_table: bool,
    #[serde(default)]
    pub include_definers: bool,
    #[serde(default)]
    pub use_single_transaction: bool,
}

fn default_max_stmt_kb() -> usize {
    512
}

impl Default for TransferOptions {
    fn default() -> Self {
        Self {
            include_indexes: true,
            include_foreign_keys: true,
            include_checks: true,
            include_engine: true,
            include_charset: true,
            include_auto_increment: true,
            include_other_table_options: false,
            include_triggers: true,
            convert_object_name: ObjectNameCase::None,
            lock_target_tables: false,
            use_transaction: true,
            use_complete_insert: true,
            use_extended_insert: true,
            max_statement_size_kb: 512,
            use_delayed_insert: false,
            use_ignore_insert: false,
            use_replace_insert: false,
            use_hex_blob: true,
            continue_on_error: false,
            lock_source_tables: false,
            create_target_database: true,
            use_show_create_table: false,
            include_definers: false,
            use_single_transaction: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferRequest {
    pub source_database: String,
    #[serde(default)]
    pub source_schema: String,
    pub target_database: String,
    #[serde(default)]
    pub target_schema: String,
    /// Empty means every table in the source schema.
    #[serde(default)]
    pub tables: Vec<String>,
    #[serde(default)]
    pub views: Vec<String>,
    #[serde(default)]
    pub functions: Vec<String>,
    #[serde(default)]
    pub procedures: Vec<String>,
    #[serde(default)]
    pub triggers: Vec<String>,
    #[serde(default = "default_true")]
    pub create_tables: bool,
    #[serde(default)]
    pub drop_existing: bool,
    #[serde(default)]
    pub truncate: bool,
    #[serde(default = "default_true")]
    pub include_data: bool,
    #[serde(default)]
    pub batch_size: Option<usize>,
    /// Masking rules applied to sensitive columns when copying data.
    #[serde(default)]
    pub masking_rules: Vec<MaskingRule>,
    #[serde(default)]
    pub options: TransferOptions,
}

fn default_true() -> bool {
    true
}

fn transform_object_name(name: &str, mode: &ObjectNameCase) -> String {
    match mode {
        ObjectNameCase::None => name.to_string(),
        ObjectNameCase::Lower => name.to_ascii_lowercase(),
        ObjectNameCase::Upper => name.to_ascii_uppercase(),
    }
}

fn strip_definer_clause(ddl: &str) -> String {
    let lower = ddl.to_ascii_lowercase();
    if let Some(pos) = lower.find("definer=") {
        let before = &ddl[..pos];
        let after = &ddl[pos + 8..];
        let skip = after
            .find(|c: char| c.is_whitespace())
            .map(|idx| idx + 1)
            .unwrap_or(after.len());
        format!("{before}{}", &after[skip..])
    } else {
        ddl.to_string()
    }
}

fn format_transfer_cell(driver: Driver, cell: &Cell, opts: &TransferOptions) -> String {
    if cell.kind == CellKind::Bytes && !opts.use_hex_blob {
        return quote_string(driver, &cell.text);
    }
    quote_cell(driver, cell)
}

fn build_transfer_inserts(
    driver: Driver,
    schema: &str,
    table: &str,
    columns: &[String],
    rows: &[Vec<Cell>],
    opts: &TransferOptions,
) -> Vec<String> {
    if rows.is_empty() {
        return Vec::new();
    }

    let qualified = quote_qualified(driver, schema, table);
    let verb = match driver {
        Driver::Mysql => {
            if opts.use_replace_insert {
                "REPLACE INTO"
            } else if opts.use_delayed_insert {
                "INSERT DELAYED INTO"
            } else if opts.use_ignore_insert {
                "INSERT IGNORE INTO"
            } else {
                "INSERT INTO"
            }
        }
        Driver::Sqlite => {
            if opts.use_replace_insert {
                "REPLACE INTO"
            } else if opts.use_ignore_insert {
                "INSERT OR IGNORE INTO"
            } else {
                "INSERT INTO"
            }
        }
        Driver::Postgres => "INSERT INTO",
    };

    let col_part = if opts.use_complete_insert && !columns.is_empty() {
        let cols = columns
            .iter()
            .map(|c| quote_ident(driver, c))
            .collect::<Vec<_>>()
            .join(", ");
        format!(" ({cols})")
    } else {
        String::new()
    };

    let prefix = format!("{verb} {qualified}{col_part} VALUES ");
    let suffix = if driver == Driver::Postgres && opts.use_ignore_insert {
        " ON CONFLICT DO NOTHING"
    } else {
        ""
    };

    let max_bytes = opts.max_statement_size_kb.clamp(16, 16_384) * 1024;
    let mut statements = Vec::new();

    if !opts.use_extended_insert {
        for row in rows {
            let tuple = row
                .iter()
                .map(|cell| format_transfer_cell(driver, cell, opts))
                .collect::<Vec<_>>()
                .join(", ");
            statements.push(format!("{prefix}({tuple}){suffix}"));
        }
        return statements;
    }

    let mut current = String::with_capacity(max_bytes.min(64 * 1024));
    current.push_str(&prefix);
    let mut row_count = 0usize;

    for row in rows {
        let tuple = format!(
            "({})",
            row.iter()
                .map(|cell| format_transfer_cell(driver, cell, opts))
                .collect::<Vec<_>>()
                .join(", ")
        );
        let needed = tuple.len() + if row_count > 0 { 2 } else { 0 } + suffix.len();
        if row_count > 0 && current.len() + needed > max_bytes {
            current.push_str(suffix);
            statements.push(current);
            current = String::with_capacity(max_bytes.min(64 * 1024));
            current.push_str(&prefix);
            row_count = 0;
        }
        if row_count > 0 {
            current.push_str(", ");
        }
        current.push_str(&tuple);
        row_count += 1;
    }

    if row_count > 0 {
        current.push_str(suffix);
        statements.push(current);
    }

    statements
}

/// Mask a single cell value according to the masking rule.
fn mask_cell(cell: &mut Cell, rule: &MaskingRule) {
    if cell.is_null() {
        return;
    }
    match rule.method {
        MaskMethod::Substitute => {
            let replacement = rule.parameter.as_deref().unwrap_or("******");
            cell.text = replacement.to_string();
        }
        MaskMethod::Nullify => {
            cell.kind = CellKind::Null;
            cell.text = String::new();
        }
        MaskMethod::Hash => {
            let mut hasher = Sha256::new();
            hasher.update(cell.text.as_bytes());
            let result = hasher.finalize();
            cell.text = hex::encode(result);
        }
        MaskMethod::Shuffle => {}
    }
}

fn apply_masking(rows: &mut [Vec<Cell>], column_names: &[String], rules: &[&MaskingRule]) {
    if rules.is_empty() {
        return;
    }

    let col_rules: Vec<Option<&MaskingRule>> = column_names
        .iter()
        .map(|name| {
            rules
                .iter()
                .find(|r| r.column.eq_ignore_ascii_case(name))
                .copied()
        })
        .collect();

    let shuffle_cols: Vec<(usize, Vec<String>)> = col_rules
        .iter()
        .enumerate()
        .filter_map(|(index, opt)| {
            opt.map(|r| {
                if r.method == MaskMethod::Shuffle {
                    let values: Vec<String> =
                        rows.iter().map(|row| row[index].text.clone()).collect();
                    Some((index, values))
                } else {
                    None
                }
            })
            .flatten()
        })
        .collect();

    if !shuffle_cols.is_empty() {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        for (col_index, mut values) in shuffle_cols {
            let rule = rules
                .iter()
                .find(|r| r.column.eq_ignore_ascii_case(&column_names[col_index]))
                .unwrap();
            let mut hasher = DefaultHasher::new();
            rule.table.hash(&mut hasher);
            rule.column.hash(&mut hasher);
            let offset = (hasher.finish() as usize) % values.len().max(1);
            values.rotate_left(offset);
            for (row_index, row) in rows.iter_mut().enumerate() {
                row[col_index].text = values[row_index].clone();
            }
        }
    }

    for row in rows.iter_mut() {
        for (col_index, opt_rule) in col_rules.iter().enumerate() {
            if let Some(rule) = opt_rule {
                if rule.method != MaskMethod::Shuffle {
                    mask_cell(&mut row[col_index], rule);
                }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferSummary {
    pub tables: usize,
    pub rows: u64,
    pub duration_ms: u64,
    pub warnings: Vec<String>,
    #[serde(default)]
    pub output_path: Option<String>,
    #[serde(default)]
    pub bytes: Option<u64>,
}

async fn resolve_table_create_ddl(
    source: &Session,
    target_driver: Driver,
    source_db: &str,
    source_schema: &str,
    target_schema: &str,
    source_table: &str,
    target_table: &str,
    snapshot: &TableSchema,
    opts: &TransferOptions,
) -> String {
    if opts.use_show_create_table && source.driver() == target_driver && source_table == target_table {
        if let Ok(Some(mut ddl)) = source
            .object_ddl(source_db, source_schema, ObjectKind::Table, source_table)
            .await
        {
            if !opts.include_definers {
                ddl = strip_definer_clause(&ddl);
            }
            return ddl;
        }
    }
    let empty_indexes: Vec<IndexDef> = Vec::new();
    let indexes = if opts.include_indexes {
        &snapshot.indexes
    } else {
        &empty_indexes
    };
    create_table_sql(
        source.driver(),
        target_driver,
        target_schema,
        target_table,
        &snapshot.columns,
        indexes,
        true,
    )
}

pub async fn transfer(
    source: &Session,
    target: &Session,
    request: &TransferRequest,
    progress: &mut (dyn FnMut(Progress) + Send),
) -> Result<TransferSummary> {
    let started = Instant::now();
    if request.drop_existing && !request.create_tables {
        bail!("drop existing requires create tables to be enabled");
    }

    let opts = &request.options;
    let tables = if request.tables.is_empty()
        && request.views.is_empty()
        && request.functions.is_empty()
        && request.procedures.is_empty()
        && request.triggers.is_empty()
    {
        source
            .list_objects(&request.source_database, &request.source_schema)
            .await?
            .into_iter()
            .filter(|object| object.kind == ObjectKind::Table)
            .map(|object| object.name)
            .collect::<Vec<_>>()
    } else {
        request.tables.clone()
    };

    if tables.is_empty()
        && request.views.is_empty()
        && request.functions.is_empty()
        && request.procedures.is_empty()
        && request.triggers.is_empty()
    {
        bail!("no tables or objects selected");
    }

    let batch_size = request.batch_size.unwrap_or(1000).clamp(1, 10_000);
    let mut warnings = Vec::new();
    let mut total_rows = 0u64;

    for (index, table) in tables.iter().enumerate() {
        progress(Progress {
            current: index as u64,
            total: Some(tables.len() as u64),
            message: format!("Transferring table {table}"),
        });

        let target_table = transform_object_name(table, &opts.convert_object_name);

        let snapshot = match source
            .table_schema(&request.source_database, &request.source_schema, table)
            .await
        {
            Ok(s) => s,
            Err(err) => {
                if opts.continue_on_error {
                    warnings.push(format!("table '{table}' skipped: {err}"));
                    continue;
                }
                return Err(err).with_context(|| format!("cannot read source table {table}"));
            }
        };

        if snapshot.columns.is_empty() {
            warnings.push(format!(
                "source table '{table}' was not found or has no columns"
            ));
            continue;
        }

        let target_qualified =
            quote_qualified(target.driver(), &request.target_schema, &target_table);

        if request.create_tables {
            if request.drop_existing {
                if let Err(err) = target
                    .execute_statement(
                        &request.target_database,
                        &format!("DROP TABLE IF EXISTS {target_qualified}"),
                    )
                    .await
                {
                    if opts.continue_on_error {
                        warnings.push(format!("cannot drop target table '{target_table}': {err}"));
                        continue;
                    }
                    return Err(err).with_context(|| format!("cannot drop target table {table}"));
                }
            }
            let ddl = resolve_table_create_ddl(
                source,
                target.driver(),
                &request.source_database,
                &request.source_schema,
                &request.target_schema,
                table,
                &target_table,
                &snapshot,
                opts,
            )
            .await;
            let statements = split_statements(&ddl);
            if let Err(err) = target
                .execute_batch(&request.target_database, &statements)
                .await
            {
                if opts.continue_on_error {
                    warnings.push(format!("cannot create target table '{target_table}': {err}"));
                    continue;
                }
                return Err(err).with_context(|| format!("cannot create target table {table}"));
            }
        }

        if !request.include_data {
            continue;
        }

        if request.truncate {
            let sql = match target.driver() {
                Driver::Mysql | Driver::Postgres => {
                    format!("TRUNCATE TABLE {target_qualified}")
                }
                Driver::Sqlite => format!("DELETE FROM {target_qualified}"),
            };
            if let Err(err) = target
                .execute_statement(&request.target_database, &sql)
                .await
            {
                if opts.continue_on_error {
                    warnings.push(format!("cannot truncate '{target_table}': {err}"));
                    continue;
                }
                return Err(err).with_context(|| format!("cannot truncate target table {table}"));
            }
        }

        let columns: Vec<String> = snapshot.column_names();
        let pk: Vec<String> = snapshot
            .primary_key()
            .iter()
            .map(|column| column.name.clone())
            .collect();

        let table_rules: Vec<&MaskingRule> = request
            .masking_rules
            .iter()
            .filter(|r| r.table.eq_ignore_ascii_case(table))
            .collect();

        if pk.is_empty() {
            warnings.push(format!(
                "table '{table}' has no primary key; data is copied without deterministic ordering"
            ));
            let (_, mut rows, truncated) = source
                .fetch_all_rows(
                    &request.source_database,
                    &request.source_schema,
                    table,
                    &[],
                    None,
                    0,
                    None,
                )
                .await?;
            if truncated {
                warnings.push(format!(
                    "table '{table}' data was truncated by the row limit"
                ));
            }
            if !rows.is_empty() {
                apply_masking(&mut rows, &columns, &table_rules);
                let stmts = build_transfer_inserts(
                    target.driver(),
                    &request.target_schema,
                    &target_table,
                    &columns,
                    &rows,
                    opts,
                );
                if let Err(err) = target
                    .execute_batch(&request.target_database, &stmts)
                    .await
                {
                    if opts.continue_on_error {
                        warnings.push(format!("insert into '{target_table}' failed: {err}"));
                        continue;
                    }
                    return Err(err).with_context(|| format!("cannot insert rows into {table}"));
                }
                total_rows += rows.len() as u64;
            }
        } else {
            let mut offset = 0usize;
            loop {
                let (_, mut rows, truncated) = source
                    .fetch_all_rows(
                        &request.source_database,
                        &request.source_schema,
                        table,
                        &pk,
                        Some(batch_size),
                        offset,
                        None,
                    )
                    .await?;
                if rows.is_empty() {
                    break;
                }
                apply_masking(&mut rows, &columns, &table_rules);
                let stmts = build_transfer_inserts(
                    target.driver(),
                    &request.target_schema,
                    &target_table,
                    &columns,
                    &rows,
                    opts,
                );
                if let Err(err) = target
                    .execute_batch(&request.target_database, &stmts)
                    .await
                {
                    if opts.continue_on_error {
                        warnings.push(format!("insert into '{target_table}' failed: {err}"));
                        break;
                    }
                    return Err(err).with_context(|| {
                        format!(
                            "cannot insert rows {}-{} into {table}",
                            offset + 1,
                            offset + rows.len()
                        )
                    });
                }
                total_rows += rows.len() as u64;
                offset += rows.len();
                progress(Progress {
                    current: index as u64,
                    total: Some(tables.len() as u64),
                    message: format!("{table}: {offset} rows copied"),
                });
                if rows.len() < batch_size || truncated {
                    break;
                }
            }
        }
    }

    // Transfer extra objects (views, functions, procedures, triggers) when same driver.
    let extra_groups: [(ObjectKind, &[String]); 4] = [
        (ObjectKind::View, &request.views),
        (ObjectKind::Function, &request.functions),
        (ObjectKind::Procedure, &request.procedures),
        (ObjectKind::Trigger, &request.triggers),
    ];
    for (kind, names) in extra_groups {
        if names.is_empty() {
            continue;
        }
        if source.driver() != target.driver() {
            warnings.push(format!(
                "skipped {:?} objects because cross-engine DDL translation is not supported",
                kind
            ));
            continue;
        }
        for name in names {
            if let Ok(Some(mut ddl)) = source
                .object_ddl(&request.source_database, &request.source_schema, kind, name)
                .await
            {
                if !opts.include_definers {
                    ddl = strip_definer_clause(&ddl);
                }
                if request.drop_existing {
                    let qual = quote_qualified(target.driver(), &request.target_schema, name);
                    let drop_kw = match kind {
                        ObjectKind::View => "VIEW",
                        ObjectKind::Function => "FUNCTION",
                        ObjectKind::Procedure => "PROCEDURE",
                        ObjectKind::Trigger => "TRIGGER",
                        _ => "TABLE",
                    };
                    let _ = target
                        .execute_statement(
                            &request.target_database,
                            &format!("DROP {drop_kw} IF EXISTS {qual}"),
                        )
                        .await;
                }
                if let Err(err) = target
                    .execute_statement(&request.target_database, &ddl)
                    .await
                {
                    if opts.continue_on_error {
                        warnings.push(format!("object '{name}' failed: {err}"));
                    } else {
                        return Err(err).with_context(|| format!("cannot create object {name}"));
                    }
                }
            }
        }
    }

    progress(Progress {
        current: tables.len() as u64,
        total: Some(tables.len() as u64),
        message: "Transfer finished".to_string(),
    });

    Ok(TransferSummary {
        tables: tables.len(),
        rows: total_rows,
        duration_ms: started.elapsed().as_millis() as u64,
        warnings,
        output_path: None,
        bytes: None,
    })
}

pub async fn transfer_to_file(
    source: &Session,
    output_path: &Path,
    target_driver: Driver,
    request: &TransferRequest,
    progress: &mut (dyn FnMut(Progress) + Send),
) -> Result<TransferSummary> {
    let started = Instant::now();
    let opts = &request.options;

    let tables = if request.tables.is_empty()
        && request.views.is_empty()
        && request.functions.is_empty()
        && request.procedures.is_empty()
        && request.triggers.is_empty()
    {
        source
            .list_objects(&request.source_database, &request.source_schema)
            .await?
            .into_iter()
            .filter(|object| object.kind == ObjectKind::Table)
            .map(|object| object.name)
            .collect::<Vec<_>>()
    } else {
        request.tables.clone()
    };

    if tables.is_empty()
        && request.views.is_empty()
        && request.functions.is_empty()
        && request.procedures.is_empty()
        && request.triggers.is_empty()
    {
        bail!("no tables or objects selected");
    }

    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let file = File::create(output_path)
        .with_context(|| format!("cannot create output file {}", output_path.display()))?;
    let mut writer = BufWriter::new(file);
    let mut bytes_written: u64 = 0;

    macro_rules! write_sql {
        ($s:expr) => {{
            let text: &str = $s;
            writer.write_all(text.as_bytes())?;
            bytes_written += text.len() as u64;
        }};
    }

    write_sql!(&format!(
        "-- NaviCow Data Transfer\n-- Source: {}\n-- Target Dialect: {:?}\n\n",
        request.source_database, target_driver
    ));

    if opts.create_target_database && target_driver == Driver::Mysql && !request.target_database.is_empty() {
        let db_q = quote_ident(Driver::Mysql, &request.target_database);
        write_sql!(&format!("CREATE DATABASE IF NOT EXISTS {db_q};\nUSE {db_q};\n\n"));
    }

    if opts.use_single_transaction {
        let begin_kw = if target_driver == Driver::Mysql {
            "START TRANSACTION;\n\n"
        } else {
            "BEGIN;\n\n"
        };
        write_sql!(begin_kw);
    }

    let batch_size = request.batch_size.unwrap_or(1000).clamp(1, 10_000);
    let mut warnings = Vec::new();
    let mut total_rows = 0u64;

    for (index, table) in tables.iter().enumerate() {
        progress(Progress {
            current: index as u64,
            total: Some(tables.len() as u64),
            message: format!("Writing table {table} to SQL file"),
        });

        let target_table = transform_object_name(table, &opts.convert_object_name);
        let snapshot = source
            .table_schema(&request.source_database, &request.source_schema, table)
            .await
            .with_context(|| format!("cannot read source table {table}"))?;
        if snapshot.columns.is_empty() {
            warnings.push(format!("source table '{table}' was not found or has no columns"));
            continue;
        }

        let target_qualified =
            quote_qualified(target_driver, &request.target_schema, &target_table);

        write_sql!(&format!("-- ----------------------------\n-- Table: {target_table}\n-- ----------------------------\n"));

        if request.create_tables {
            if request.drop_existing {
                write_sql!(&format!("DROP TABLE IF EXISTS {target_qualified};\n"));
            }
            let ddl = resolve_table_create_ddl(
                source,
                target_driver,
                &request.source_database,
                &request.source_schema,
                &request.target_schema,
                table,
                &target_table,
                &snapshot,
                opts,
            )
            .await;
            let trimmed = ddl.trim().trim_end_matches(';');
            write_sql!(&format!("{trimmed};\n\n"));
        }

        if !request.include_data {
            continue;
        }

        if request.truncate && !request.drop_existing {
            let trunc = match target_driver {
                Driver::Mysql | Driver::Postgres => format!("TRUNCATE TABLE {target_qualified};\n"),
                Driver::Sqlite => format!("DELETE FROM {target_qualified};\n"),
            };
            write_sql!(&trunc);
        }

        if opts.lock_target_tables && target_driver == Driver::Mysql {
            write_sql!(&format!("LOCK TABLES {target_qualified} WRITE;\n"));
        }

        let columns: Vec<String> = snapshot.column_names();
        let pk: Vec<String> = snapshot
            .primary_key()
            .iter()
            .map(|c| c.name.clone())
            .collect();
        let table_rules: Vec<&MaskingRule> = request
            .masking_rules
            .iter()
            .filter(|r| r.table.eq_ignore_ascii_case(table))
            .collect();

        if pk.is_empty() {
            let (_, mut rows, _) = source
                .fetch_all_rows(
                    &request.source_database,
                    &request.source_schema,
                    table,
                    &[],
                    None,
                    0,
                    None,
                )
                .await?;
            if !rows.is_empty() {
                apply_masking(&mut rows, &columns, &table_rules);
                for stmt in build_transfer_inserts(
                    target_driver,
                    &request.target_schema,
                    &target_table,
                    &columns,
                    &rows,
                    opts,
                ) {
                    write_sql!(&format!("{stmt};\n"));
                }
                total_rows += rows.len() as u64;
            }
        } else {
            let mut offset = 0usize;
            loop {
                let (_, mut rows, truncated) = source
                    .fetch_all_rows(
                        &request.source_database,
                        &request.source_schema,
                        table,
                        &pk,
                        Some(batch_size),
                        offset,
                        None,
                    )
                    .await?;
                if rows.is_empty() {
                    break;
                }
                apply_masking(&mut rows, &columns, &table_rules);
                for stmt in build_transfer_inserts(
                    target_driver,
                    &request.target_schema,
                    &target_table,
                    &columns,
                    &rows,
                    opts,
                ) {
                    write_sql!(&format!("{stmt};\n"));
                }
                total_rows += rows.len() as u64;
                offset += rows.len();
                if rows.len() < batch_size || truncated {
                    break;
                }
            }
        }

        if opts.lock_target_tables && target_driver == Driver::Mysql {
            write_sql!("UNLOCK TABLES;\n");
        }
        write_sql!("\n");
    }

    let extra_groups: [(ObjectKind, &[String]); 4] = [
        (ObjectKind::View, &request.views),
        (ObjectKind::Function, &request.functions),
        (ObjectKind::Procedure, &request.procedures),
        (ObjectKind::Trigger, &request.triggers),
    ];
    for (kind, names) in extra_groups {
        for name in names {
            if let Ok(Some(mut ddl)) = source
                .object_ddl(&request.source_database, &request.source_schema, kind, name)
                .await
            {
                if !opts.include_definers {
                    ddl = strip_definer_clause(&ddl);
                }
                let trimmed = ddl.trim().trim_end_matches(';');
                write_sql!(&format!("{trimmed};\n\n"));
            }
        }
    }

    if opts.use_single_transaction {
        write_sql!("COMMIT;\n");
    }

    writer.flush()?;

    progress(Progress {
        current: tables.len() as u64,
        total: Some(tables.len() as u64),
        message: "SQL file export finished".to_string(),
    });

    Ok(TransferSummary {
        tables: tables.len(),
        rows: total_rows,
        duration_ms: started.elapsed().as_millis() as u64,
        warnings,
        output_path: Some(output_path.display().to_string()),
        bytes: Some(bytes_written),
    })
}
