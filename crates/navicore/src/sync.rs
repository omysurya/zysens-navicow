//! Schema comparison and row-level data synchronisation.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::ddl::{alter_table_sql, create_table_sql, ColumnChange};
use crate::import::build_insert;
use crate::model::*;
use crate::session::Session;
use crate::sql::{quote_cell, quote_ident, quote_qualified};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StructureCaseSensitivity {
    Default,
    CaseSensitive,
    CaseInsensitive,
}

impl Default for StructureCaseSensitivity {
    fn default() -> Self {
        Self::Default
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StructureCompareOptions {
    #[serde(default = "default_true")]
    pub compare_tables: bool,
    #[serde(default = "default_true")]
    pub compare_primary_keys: bool,
    #[serde(default = "default_true")]
    pub compare_foreign_keys: bool,
    #[serde(default = "default_true")]
    pub compare_checks: bool,
    #[serde(default = "default_true")]
    pub compare_charset: bool,
    #[serde(default = "default_true")]
    pub compare_auto_increment: bool,
    #[serde(default = "default_true")]
    pub compare_partitions: bool,
    #[serde(default = "default_true")]
    pub compare_table_options: bool,
    #[serde(default = "default_true")]
    pub compare_views: bool,
    #[serde(default = "default_true")]
    pub compare_functions: bool,
    #[serde(default = "default_true")]
    pub compare_indexes: bool,
    #[serde(default = "default_true")]
    pub compare_sequences: bool,
    #[serde(default = "default_true")]
    pub compare_triggers: bool,
    #[serde(default = "default_true")]
    pub compare_events: bool,
    #[serde(default = "default_true")]
    pub compare_owners: bool,
    #[serde(default)]
    pub case_sensitivity: StructureCaseSensitivity,
}

impl Default for StructureCompareOptions {
    fn default() -> Self {
        Self {
            compare_tables: true,
            compare_primary_keys: true,
            compare_foreign_keys: true,
            compare_checks: true,
            compare_charset: true,
            compare_auto_increment: true,
            compare_partitions: true,
            compare_table_options: true,
            compare_views: true,
            compare_functions: true,
            compare_indexes: true,
            compare_sequences: true,
            compare_triggers: true,
            compare_events: true,
            compare_owners: true,
            case_sensitivity: StructureCaseSensitivity::Default,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StructureOperation {
    Create,
    Modify,
    Delete,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StructureDiffItem {
    pub id: String,
    pub object_kind: ObjectKind,
    pub source_name: Option<String>,
    pub target_name: Option<String>,
    pub operation: StructureOperation,
    pub source_ddl: String,
    pub target_ddl: String,
    pub statements: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StructureSyncRequest {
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
    pub drop_extra_columns: bool,
    #[serde(default)]
    pub drop_extra_tables: bool,
    #[serde(default)]
    pub options: StructureCompareOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StructurePlan {
    pub statements: Vec<String>,
    pub warnings: Vec<String>,
    pub tables_created: usize,
    pub tables_altered: usize,
    pub tables_dropped: usize,
    #[serde(default)]
    pub objects_unchanged: usize,
    #[serde(default)]
    pub items: Vec<StructureDiffItem>,
    pub duration_ms: u64,
}

fn normalize_key(name: &str, cs: &StructureCaseSensitivity) -> String {
    match cs {
        StructureCaseSensitivity::CaseSensitive => name.to_string(),
        StructureCaseSensitivity::Default | StructureCaseSensitivity::CaseInsensitive => {
            name.to_ascii_lowercase()
        }
    }
}

fn strip_ci_token_with_value(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let prefix_lower = prefix.to_ascii_lowercase();
    while !rest.is_empty() {
        let rest_lower = rest.to_ascii_lowercase();
        if let Some(pos) = rest_lower.find(&prefix_lower) {
            out.push_str(&rest[..pos]);
            let after = &rest[pos + prefix.len()..];
            let trimmed = after.trim_start();
            // Consume until whitespace or end of quoted value
            let skip = if let Some(q) = trimmed.chars().next().filter(|c| *c == '\'' || *c == '`') {
                let mut chars = trimmed.char_indices();
                chars.next();
                chars
                    .find(|(_, c)| *c == q)
                    .map(|(idx, c)| idx + c.len_utf8())
                    .unwrap_or(trimmed.len())
            } else {
                trimmed
                    .find(|c: char| c.is_whitespace() || c == ';')
                    .unwrap_or(trimmed.len())
            };
            let consumed = (after.len() - trimmed.len()) + skip;
            rest = &after[consumed..];
        } else {
            out.push_str(rest);
            break;
        }
    }
    out
}

fn normalize_ddl_for_compare(ddl: &str, opts: &StructureCompareOptions) -> String {
    let mut s = ddl.replace("\r\n", "\n");
    if !opts.compare_auto_increment {
        s = strip_ci_token_with_value(&s, "AUTO_INCREMENT=");
    }
    if !opts.compare_charset {
        s = strip_ci_token_with_value(&s, "DEFAULT CHARSET=");
        s = strip_ci_token_with_value(&s, "CHARACTER SET ");
        s = strip_ci_token_with_value(&s, "COLLATE=");
        s = strip_ci_token_with_value(&s, "COLLATE ");
    }
    if !opts.compare_table_options {
        s = strip_ci_token_with_value(&s, "ENGINE=");
        s = strip_ci_token_with_value(&s, "ROW_FORMAT=");
        s = strip_ci_token_with_value(&s, "COMMENT=");
    }
    if !opts.compare_owners {
        s = strip_ci_token_with_value(&s, "DEFINER=");
    }
    s.lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn drop_object_sql(driver: Driver, schema: &str, kind: ObjectKind, name: &str) -> String {
    let qual = quote_qualified(driver, schema, name);
    match kind {
        ObjectKind::Table => format!("DROP TABLE {qual}"),
        ObjectKind::View => format!("DROP VIEW IF EXISTS {qual}"),
        ObjectKind::MaterializedView => format!("DROP MATERIALIZED VIEW IF EXISTS {qual}"),
        ObjectKind::Function => format!("DROP FUNCTION IF EXISTS {qual}"),
        ObjectKind::Procedure => format!("DROP PROCEDURE IF EXISTS {qual}"),
        ObjectKind::Trigger => format!("DROP TRIGGER IF EXISTS {qual}"),
        ObjectKind::Sequence => format!("DROP SEQUENCE IF EXISTS {qual}"),
    }
}

pub async fn structure_plan(
    source: &Session,
    target: &Session,
    request: &StructureSyncRequest,
) -> Result<StructurePlan> {
    let started = Instant::now();
    let opts = &request.options;
    let cs = &opts.case_sensitivity;

    let source_objects = source
        .list_objects(&request.source_database, &request.source_schema)
        .await?;
    let target_objects = target
        .list_objects(&request.target_database, &request.target_schema)
        .await?;

    let all_source_tables: Vec<String> = source_objects
        .iter()
        .filter(|object| object.kind == ObjectKind::Table)
        .map(|object| object.name.clone())
        .collect();

    let mut statements = Vec::new();
    let mut warnings = Vec::new();
    let mut items = Vec::new();
    let mut tables_created = 0;
    let mut tables_altered = 0;
    let mut tables_dropped = 0;
    let mut objects_unchanged = 0;

    if opts.compare_tables {
        let selected = if request.tables.is_empty() {
            all_source_tables.clone()
        } else {
            request.tables.clone()
        };
        if selected.is_empty() && request.tables.is_empty() && source_objects.is_empty() {
            bail!("no tables selected");
        }

        let target_tables_map: HashMap<String, String> = target_objects
            .iter()
            .filter(|object| object.kind == ObjectKind::Table)
            .map(|object| (normalize_key(&object.name, cs), object.name.clone()))
            .collect();

        for table in &selected {
            let source_schema = source
                .table_schema(&request.source_database, &request.source_schema, table)
                .await
                .with_context(|| format!("cannot read source table {table}"))?;
            if source_schema.columns.is_empty() {
                warnings.push(format!("source table '{table}' was not found"));
                continue;
            }

            let target_lookup_name = target_tables_map
                .get(&normalize_key(table, cs))
                .cloned()
                .unwrap_or_else(|| table.clone());

            let target_schema = target
                .table_schema(
                    &request.target_database,
                    &request.target_schema,
                    &target_lookup_name,
                )
                .await
                .context("cannot read target schema")?;

            let source_ddl = if source.driver() == target.driver() {
                source
                    .object_ddl(
                        &request.source_database,
                        &request.source_schema,
                        ObjectKind::Table,
                        table,
                    )
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| {
                        create_table_sql(
                            source.driver(),
                            source.driver(),
                            &request.source_schema,
                            table,
                            &source_schema.columns,
                            &source_schema.indexes,
                            false,
                        )
                    })
            } else {
                create_table_sql(
                    source.driver(),
                    source.driver(),
                    &request.source_schema,
                    table,
                    &source_schema.columns,
                    &source_schema.indexes,
                    false,
                )
            };

            if target_schema.columns.is_empty() {
                let create_stmt = create_table_sql(
                    source.driver(),
                    target.driver(),
                    &request.target_schema,
                    table,
                    &source_schema.columns,
                    &source_schema.indexes,
                    true,
                );
                statements.push(create_stmt.clone());
                tables_created += 1;
                items.push(StructureDiffItem {
                    id: format!("table:{table}"),
                    object_kind: ObjectKind::Table,
                    source_name: Some(table.clone()),
                    target_name: None,
                    operation: StructureOperation::Create,
                    source_ddl,
                    target_ddl: String::new(),
                    statements: vec![create_stmt],
                    warnings: Vec::new(),
                });
                continue;
            }

            let target_ddl = if source.driver() == target.driver() {
                target
                    .object_ddl(
                        &request.target_database,
                        &request.target_schema,
                        ObjectKind::Table,
                        &target_lookup_name,
                    )
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| {
                        create_table_sql(
                            target.driver(),
                            target.driver(),
                            &request.target_schema,
                            &target_lookup_name,
                            &target_schema.columns,
                            &target_schema.indexes,
                            false,
                        )
                    })
            } else {
                create_table_sql(
                    target.driver(),
                    target.driver(),
                    &request.target_schema,
                    &target_lookup_name,
                    &target_schema.columns,
                    &target_schema.indexes,
                    false,
                )
            };

            let mut item_statements = Vec::new();
            let mut item_warnings = Vec::new();
            let mut changes: Vec<ColumnChange> = Vec::new();
            let target_lookup: HashMap<String, &ColumnDef> = target_schema
                .columns
                .iter()
                .map(|column| (normalize_key(&column.name, cs), column))
                .collect();
            let source_names: HashSet<String> = source_schema
                .columns
                .iter()
                .map(|column| normalize_key(&column.name, cs))
                .collect();

            for column in &source_schema.columns {
                match target_lookup.get(&normalize_key(&column.name, cs)) {
                    None => {
                        let mut addition = column.clone();
                        if !addition.nullable && addition.default.is_none() {
                            let warn = format!(
                                "column '{}.{}' is added as nullable because existing rows need a value",
                                table, column.name
                            );
                            item_warnings.push(warn.clone());
                            warnings.push(warn);
                            addition.nullable = true;
                        }
                        changes.push(ColumnChange::Add(addition));
                    }
                    Some(existing) => {
                        let same_type = existing.raw_type.eq_ignore_ascii_case(&column.raw_type);
                        let same_null = existing.nullable == column.nullable;
                        let same_default =
                            normalize_default(&existing.default) == normalize_default(&column.default);
                        if source.driver() == target.driver()
                            && (!same_type || !same_null || !same_default)
                        {
                            changes.push(ColumnChange::Modify {
                                before: (*existing).clone(),
                                after: column.clone(),
                            });
                        }
                    }
                }
            }

            if request.drop_extra_columns {
                for column in &target_schema.columns {
                    if !source_names.contains(&normalize_key(&column.name, cs)) {
                        changes.push(ColumnChange::Drop(column.clone()));
                    }
                }
            }

            if opts.compare_primary_keys {
                let source_pk: HashSet<String> = source_schema
                    .primary_key()
                    .iter()
                    .map(|column| normalize_key(&column.name, cs))
                    .collect();
                let target_pk: HashSet<String> = target_schema
                    .primary_key()
                    .iter()
                    .map(|column| normalize_key(&column.name, cs))
                    .collect();
                if source_pk != target_pk {
                    let warn = format!(
                        "primary key difference on '{table}' is not applied automatically"
                    );
                    item_warnings.push(warn.clone());
                    warnings.push(warn);
                }
            }

            let (alter_statements, alter_warnings) = alter_table_sql(
                source.driver(),
                target.driver(),
                &request.target_schema,
                &target_lookup_name,
                &changes,
            );
            item_statements.extend(alter_statements);
            item_warnings.extend(alter_warnings.clone());
            warnings.extend(alter_warnings);

            if opts.compare_indexes {
                let target_indexes: HashSet<String> = target_schema
                    .indexes
                    .iter()
                    .map(|index| normalize_key(&index.name, cs))
                    .collect();
                for index in &source_schema.indexes {
                    if index.primary || target_indexes.contains(&normalize_key(&index.name, cs)) {
                        continue;
                    }
                    if source.driver() == target.driver() {
                        if let Some(ddl) = &index.ddl {
                            item_statements.push(ddl.clone());
                            continue;
                        }
                    }
                    if !index.columns.is_empty() {
                        item_statements.push(format!(
                            "CREATE {}INDEX {} ON {} ({})",
                            if index.unique { "UNIQUE " } else { "" },
                            quote_ident(target.driver(), &index.name),
                            quote_qualified(target.driver(), &request.target_schema, &target_lookup_name),
                            index
                                .columns
                                .iter()
                                .map(|column| quote_ident(target.driver(), column))
                                .collect::<Vec<_>>()
                                .join(", ")
                        ));
                    }
                }
            }

            let has_diff = !item_statements.is_empty() || !item_warnings.is_empty();
            if has_diff {
                tables_altered += 1;
                statements.extend(item_statements.clone());
                items.push(StructureDiffItem {
                    id: format!("table:{table}"),
                    object_kind: ObjectKind::Table,
                    source_name: Some(table.clone()),
                    target_name: Some(target_lookup_name),
                    operation: StructureOperation::Modify,
                    source_ddl,
                    target_ddl,
                    statements: item_statements,
                    warnings: item_warnings,
                });
            } else {
                objects_unchanged += 1;
                items.push(StructureDiffItem {
                    id: format!("table:{table}"),
                    object_kind: ObjectKind::Table,
                    source_name: Some(table.clone()),
                    target_name: Some(target_lookup_name),
                    operation: StructureOperation::None,
                    source_ddl,
                    target_ddl,
                    statements: Vec::new(),
                    warnings: Vec::new(),
                });
            }
        }

        if request.tables.is_empty() {
            let source_set: HashSet<String> = all_source_tables
                .iter()
                .map(|t| normalize_key(t, cs))
                .collect();
            for obj in target_objects.iter().filter(|o| o.kind == ObjectKind::Table) {
                if !source_set.contains(&normalize_key(&obj.name, cs)) {
                    let drop_stmt = format!(
                        "DROP TABLE {}",
                        quote_qualified(target.driver(), &request.target_schema, &obj.name)
                    );
                    let target_ddl = target
                        .object_ddl(
                            &request.target_database,
                            &request.target_schema,
                            ObjectKind::Table,
                            &obj.name,
                        )
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or_default();
                    if request.drop_extra_tables {
                        statements.push(drop_stmt.clone());
                        tables_dropped += 1;
                    }
                    items.push(StructureDiffItem {
                        id: format!("table:{}", obj.name),
                        object_kind: ObjectKind::Table,
                        source_name: None,
                        target_name: Some(obj.name.clone()),
                        operation: StructureOperation::Delete,
                        source_ddl: String::new(),
                        target_ddl,
                        statements: vec![drop_stmt],
                        warnings: Vec::new(),
                    });
                }
            }
        } else if request.drop_extra_tables {
            warnings.push(
                "drop extra tables was ignored because only a subset of tables was selected"
                    .to_string(),
            );
        }
    }

    if request.tables.is_empty() {
        let mut extra_kinds: Vec<ObjectKind> = Vec::new();
        if opts.compare_views {
            extra_kinds.push(ObjectKind::View);
            extra_kinds.push(ObjectKind::MaterializedView);
        }
        if opts.compare_functions {
            extra_kinds.push(ObjectKind::Function);
            extra_kinds.push(ObjectKind::Procedure);
        }
        if opts.compare_triggers {
            extra_kinds.push(ObjectKind::Trigger);
        }
        if opts.compare_sequences {
            extra_kinds.push(ObjectKind::Sequence);
        }

        for kind in extra_kinds {
            let src_list: Vec<&DbObject> = source_objects.iter().filter(|o| o.kind == kind).collect();
            let tgt_list: Vec<&DbObject> = target_objects.iter().filter(|o| o.kind == kind).collect();
            let tgt_map: HashMap<String, &DbObject> = tgt_list
                .iter()
                .map(|o| (normalize_key(&o.name, cs), *o))
                .collect();
            let src_keys: HashSet<String> = src_list
                .iter()
                .map(|o| normalize_key(&o.name, cs))
                .collect();

            for src_obj in src_list {
                let key = normalize_key(&src_obj.name, cs);
                let src_ddl = source
                    .object_ddl(&request.source_database, &src_obj.schema, kind, &src_obj.name)
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_default();

                if let Some(tgt_obj) = tgt_map.get(&key) {
                    let tgt_ddl = target
                        .object_ddl(&request.target_database, &tgt_obj.schema, kind, &tgt_obj.name)
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or_default();
                    let norm_src = normalize_ddl_for_compare(&src_ddl, opts);
                    let norm_tgt = normalize_ddl_for_compare(&tgt_ddl, opts);
                    if norm_src == norm_tgt || (src_ddl.is_empty() && tgt_ddl.is_empty()) {
                        objects_unchanged += 1;
                        items.push(StructureDiffItem {
                            id: format!("{:?}:{}", kind, src_obj.name),
                            object_kind: kind,
                            source_name: Some(src_obj.name.clone()),
                            target_name: Some(tgt_obj.name.clone()),
                            operation: StructureOperation::None,
                            source_ddl: src_ddl,
                            target_ddl: tgt_ddl,
                            statements: Vec::new(),
                            warnings: Vec::new(),
                        });
                    } else {
                        let mut stmts = Vec::new();
                        if !src_ddl.is_empty() && source.driver() == target.driver() {
                            stmts.push(drop_object_sql(
                                target.driver(),
                                &request.target_schema,
                                kind,
                                &tgt_obj.name,
                            ));
                            stmts.push(src_ddl.clone());
                        }
                        statements.extend(stmts.clone());
                        items.push(StructureDiffItem {
                            id: format!("{:?}:{}", kind, src_obj.name),
                            object_kind: kind,
                            source_name: Some(src_obj.name.clone()),
                            target_name: Some(tgt_obj.name.clone()),
                            operation: StructureOperation::Modify,
                            source_ddl: src_ddl,
                            target_ddl: tgt_ddl,
                            statements: stmts,
                            warnings: Vec::new(),
                        });
                    }
                } else {
                    let stmts = if !src_ddl.is_empty() && source.driver() == target.driver() {
                        vec![src_ddl.clone()]
                    } else {
                        Vec::new()
                    };
                    statements.extend(stmts.clone());
                    items.push(StructureDiffItem {
                        id: format!("{:?}:{}", kind, src_obj.name),
                        object_kind: kind,
                        source_name: Some(src_obj.name.clone()),
                        target_name: None,
                        operation: StructureOperation::Create,
                        source_ddl: src_ddl,
                        target_ddl: String::new(),
                        statements: stmts,
                        warnings: Vec::new(),
                    });
                }
            }

            for tgt_obj in tgt_list {
                if !src_keys.contains(&normalize_key(&tgt_obj.name, cs)) {
                    let tgt_ddl = target
                        .object_ddl(&request.target_database, &tgt_obj.schema, kind, &tgt_obj.name)
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or_default();
                    let drop_stmt = drop_object_sql(
                        target.driver(),
                        &request.target_schema,
                        kind,
                        &tgt_obj.name,
                    );
                    if request.drop_extra_tables {
                        statements.push(drop_stmt.clone());
                    }
                    items.push(StructureDiffItem {
                        id: format!("{:?}:{}", kind, tgt_obj.name),
                        object_kind: kind,
                        source_name: None,
                        target_name: Some(tgt_obj.name.clone()),
                        operation: StructureOperation::Delete,
                        source_ddl: String::new(),
                        target_ddl: tgt_ddl,
                        statements: vec![drop_stmt],
                        warnings: Vec::new(),
                    });
                }
            }
        }
    }

    Ok(StructurePlan {
        statements,
        warnings,
        tables_created,
        tables_altered,
        tables_dropped,
        objects_unchanged,
        items,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

fn normalize_default(default: &Option<String>) -> Option<String> {
    default.as_ref().map(|value| {
        value
            .trim()
            .trim_start_matches('(')
            .trim_end_matches(')')
            .trim_matches('\'')
            .to_ascii_lowercase()
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataSyncRequest {
    pub source_database: String,
    #[serde(default)]
    pub source_schema: String,
    pub target_database: String,
    #[serde(default)]
    pub target_schema: String,
    #[serde(default)]
    pub tables: Vec<String>,
    #[serde(default = "default_true")]
    pub insert_missing: bool,
    #[serde(default = "default_true")]
    pub update_different: bool,
    #[serde(default)]
    pub delete_extra: bool,
    /// Optional WHERE clause applied to both source and target when reading
    /// rows, so only a subset of rows is compared and synchronized.
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub preview_limit: Option<usize>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataSyncPlan {
    pub statements: Vec<String>,
    pub warnings: Vec<String>,
    pub tables: usize,
    pub inserts: usize,
    pub updates: usize,
    pub deletes: usize,
    pub truncated: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataSyncSummary {
    pub tables: usize,
    pub inserts: usize,
    pub updates: usize,
    pub deletes: usize,
    pub warnings: Vec<String>,
    pub duration_ms: u64,
}

struct TableDiff {
    statements: Vec<String>,
    inserts: usize,
    updates: usize,
    deletes: usize,
    warnings: Vec<String>,
}

pub async fn data_plan(
    source: &Session,
    target: &Session,
    request: &DataSyncRequest,
) -> Result<DataSyncPlan> {
    let started = Instant::now();
    let tables = select_tables(
        source,
        &request.source_database,
        &request.source_schema,
        &request.tables,
    )
    .await?;
    let preview_limit = request.preview_limit.unwrap_or(500);
    let mut statements = Vec::new();
    let mut warnings = Vec::new();
    let mut inserts = 0;
    let mut updates = 0;
    let mut deletes = 0;
    let mut truncated = false;

    if request.delete_extra && request.filter.is_some() {
        warnings.push(
            "delete_extra with a WHERE filter may delete target rows that do not match the source filter; preview carefully"
                .to_string(),
        );
    }

    for table in &tables {
        match diff_table(source, target, request, table).await? {
            Some(diff) => {
                warnings.extend(diff.warnings);
                inserts += diff.inserts;
                updates += diff.updates;
                deletes += diff.deletes;
                if statements.len() < preview_limit {
                    let remaining = preview_limit - statements.len();
                    let diff_len = diff.statements.len();
                    statements.extend(diff.statements.into_iter().take(remaining));
                    if diff_len > remaining {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            None => {}
        }
    }

    if statements.len() >= preview_limit {
        truncated = true;
    }

    Ok(DataSyncPlan {
        statements,
        warnings,
        tables: tables.len(),
        inserts,
        updates,
        deletes,
        truncated,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

pub async fn apply_data_sync(
    source: &Session,
    target: &Session,
    request: &DataSyncRequest,
    progress: &mut (dyn FnMut(Progress) + Send),
) -> Result<DataSyncSummary> {
    let started = Instant::now();
    let tables = select_tables(
        source,
        &request.source_database,
        &request.source_schema,
        &request.tables,
    )
    .await?;
    let mut warnings = Vec::new();
    let mut inserts = 0;
    let mut updates = 0;
    let mut deletes = 0;

    for (index, table) in tables.iter().enumerate() {
        progress(Progress {
            current: index as u64,
            total: Some(tables.len() as u64),
            message: format!("Synchronising table {table}"),
        });
        if let Some(diff) = diff_table(source, target, request, table).await? {
            warnings.extend(diff.warnings);
            inserts += diff.inserts;
            updates += diff.updates;
            deletes += diff.deletes;
            for chunk in diff.statements.chunks(250) {
                target
                    .execute_batch(&request.target_database, chunk)
                    .await
                    .with_context(|| format!("cannot apply data changes for {table}"))?;
            }
        }
    }

    progress(Progress {
        current: tables.len() as u64,
        total: Some(tables.len() as u64),
        message: "Data sync finished".to_string(),
    });

    Ok(DataSyncSummary {
        tables: tables.len(),
        inserts,
        updates,
        deletes,
        warnings,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

async fn select_tables(
    source: &Session,
    database: &str,
    schema: &str,
    requested: &[String],
) -> Result<Vec<String>> {
    if !requested.is_empty() {
        return Ok(requested.to_vec());
    }
    Ok(source
        .list_objects(database, schema)
        .await?
        .into_iter()
        .filter(|object| object.kind == ObjectKind::Table)
        .map(|object| object.name)
        .collect())
}

async fn diff_table(
    source: &Session,
    target: &Session,
    request: &DataSyncRequest,
    table: &str,
) -> Result<Option<TableDiff>> {
    let source_schema = source
        .table_schema(&request.source_database, &request.source_schema, table)
        .await
        .with_context(|| format!("cannot read source table {table}"))?;
    if source_schema.columns.is_empty() {
        return Ok(None);
    }
    let pk: Vec<&ColumnDef> = source_schema.primary_key();
    if pk.is_empty() {
        return Ok(Some(TableDiff {
            statements: Vec::new(),
            inserts: 0,
            updates: 0,
            deletes: 0,
            warnings: vec![format!(
                "table '{table}' has no primary key; row sync skipped"
            )],
        }));
    }

    let target_schema = target
        .table_schema(&request.target_database, &request.target_schema, table)
        .await
        .with_context(|| format!("cannot read target table {table}"))?;
    if target_schema.columns.is_empty() {
        return Ok(Some(TableDiff {
            statements: Vec::new(),
            inserts: 0,
            updates: 0,
            deletes: 0,
            warnings: vec![format!(
                "target table '{table}' does not exist; run Sync Structure first"
            )],
        }));
    }

    let source_names: HashSet<String> = source_schema
        .columns
        .iter()
        .map(|column| column.name.to_ascii_lowercase())
        .collect();
    let target_names: HashSet<String> = target_schema
        .columns
        .iter()
        .map(|column| column.name.to_ascii_lowercase())
        .collect();
    if !source_names.is_subset(&target_names) {
        return Ok(Some(TableDiff {
            statements: Vec::new(),
            inserts: 0,
            updates: 0,
            deletes: 0,
            warnings: vec![format!(
                "target table '{table}' is missing columns; run Sync Structure first"
            )],
        }));
    }

    let pk_names: Vec<String> = pk.iter().map(|column| column.name.clone()).collect();
    let columns: Vec<String> = source_schema.column_names();
    let pk_indices: Vec<usize> = pk_names
        .iter()
        .filter_map(|name| source_schema.columns.iter().position(|c| &c.name == name))
        .collect();
    // Column order can differ between the two tables (for example after an
    // ALTER TABLE ADD COLUMN appends to the target), so compare by name.
    let target_indices: Vec<Option<usize>> = source_schema
        .columns
        .iter()
        .map(|column| {
            target_schema
                .columns
                .iter()
                .position(|candidate| candidate.name.eq_ignore_ascii_case(&column.name))
        })
        .collect();
    let target_pk_indices: Vec<usize> = pk_names
        .iter()
        .filter_map(|name| {
            target_schema
                .columns
                .iter()
                .position(|column| column.name.eq_ignore_ascii_case(name))
        })
        .collect();

    let (_, source_rows, source_truncated) = source
        .fetch_all_rows(
            &request.source_database,
            &request.source_schema,
            table,
            &pk_names,
            None,
            0,
            request.filter.as_deref(),
        )
        .await?;
    let (_, target_rows, target_truncated) = target
        .fetch_all_rows(
            &request.target_database,
            &request.target_schema,
            table,
            &pk_names,
            None,
            0,
            request.filter.as_deref(),
        )
        .await?;

    let mut warnings = Vec::new();
    if source_truncated || target_truncated {
        warnings.push(format!(
            "table '{table}' exceeded the row limit and was only partially compared"
        ));
    }
    if source.driver() != target.driver() {
        warnings.push(format!(
            "table '{table}' is compared across different engines; temporal and numeric formatting may differ"
        ));
    }

    let source_map = rows_by_pk(&source_rows, &pk_indices, table, &mut warnings);
    let mut target_map = rows_by_pk(&target_rows, &target_pk_indices, table, &mut warnings);

    let mut statements = Vec::new();
    let mut inserts = 0;
    let mut updates = 0;
    let mut deletes = 0;

    for (key, row) in &source_map {
        match target_map.get(key) {
            None => {
                if request.insert_missing {
                    statements.push(build_insert(
                        target.driver(),
                        &request.target_schema,
                        table,
                        &columns,
                        std::slice::from_ref(row),
                    )?);
                    inserts += 1;
                }
            }
            Some(existing) => {
                if request.update_different
                    && rows_differ(row, existing, &pk_indices, &target_indices)
                {
                    statements.push(build_update(
                        target.driver(),
                        &request.target_schema,
                        table,
                        &source_schema.columns,
                        &pk_indices,
                        row,
                    ));
                    updates += 1;
                }
            }
        }
        target_map.remove(key);
    }

    if request.delete_extra {
        for (_, row) in target_map {
            statements.push(build_delete(
                target.driver(),
                &request.target_schema,
                table,
                &source_schema.columns,
                &pk_indices,
                &row,
            ));
            deletes += 1;
        }
    }

    Ok(Some(TableDiff {
        statements,
        inserts,
        updates,
        deletes,
        warnings,
    }))
}

fn rows_by_pk(
    rows: &[Vec<Cell>],
    pk_indices: &[usize],
    table: &str,
    warnings: &mut Vec<String>,
) -> HashMap<String, Vec<Cell>> {
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        let key = row_key(row, pk_indices);
        if map.contains_key(&key) {
            warnings.push(format!(
                "table '{table}' contains duplicate primary key values; one row was skipped"
            ));
            continue;
        }
        map.insert(key, row.clone());
    }
    map
}

fn row_key(row: &[Cell], pk_indices: &[usize]) -> String {
    pk_indices
        .iter()
        .map(|index| match row.get(*index) {
            Some(cell) => format!("{}:{}", cell_kind_tag(cell.kind), cell.text),
            None => "?:".to_string(),
        })
        .collect::<Vec<_>>()
        .join("\u{1f}")
}

fn cell_kind_tag(kind: CellKind) -> &'static str {
    match kind {
        CellKind::Null => "n",
        CellKind::Bool => "b",
        CellKind::Int => "i",
        CellKind::Float => "f",
        CellKind::Text => "t",
        CellKind::Bytes => "x",
        CellKind::Temporal => "d",
        CellKind::Json => "j",
    }
}

fn rows_differ(
    left: &[Cell],
    right: &[Cell],
    pk_indices: &[usize],
    target_indices: &[Option<usize>],
) -> bool {
    for (index, cell) in left.iter().enumerate() {
        if pk_indices.contains(&index) {
            continue;
        }
        let Some(target_index) = target_indices.get(index).copied().flatten() else {
            return true;
        };
        match right.get(target_index) {
            Some(other) if other.text == cell.text => {}
            _ => return true,
        }
    }
    false
}

fn build_update(
    driver: Driver,
    schema: &str,
    table: &str,
    columns: &[ColumnDef],
    pk_indices: &[usize],
    row: &[Cell],
) -> String {
    let set_clause = columns
        .iter()
        .enumerate()
        .filter(|(index, _)| !pk_indices.contains(index))
        .filter_map(|(index, column)| {
            row.get(index).map(|cell| {
                format!(
                    "{} = {}",
                    quote_ident(driver, &column.name),
                    quote_cell(driver, cell)
                )
            })
        })
        .collect::<Vec<_>>()
        .join(", ");
    let where_clause = pk_indices
        .iter()
        .filter_map(|index| {
            columns.get(*index).and_then(|column| {
                row.get(*index).map(|cell| {
                    format!(
                        "{} = {}",
                        quote_ident(driver, &column.name),
                        quote_cell(driver, cell)
                    )
                })
            })
        })
        .collect::<Vec<_>>()
        .join(" AND ");
    format!(
        "UPDATE {} SET {set_clause} WHERE {where_clause}",
        quote_qualified(driver, schema, table)
    )
}

fn build_delete(
    driver: Driver,
    schema: &str,
    table: &str,
    columns: &[ColumnDef],
    pk_indices: &[usize],
    row: &[Cell],
) -> String {
    let where_clause = pk_indices
        .iter()
        .filter_map(|index| {
            columns.get(*index).and_then(|column| {
                row.get(*index).map(|cell| {
                    format!(
                        "{} = {}",
                        quote_ident(driver, &column.name),
                        quote_cell(driver, cell)
                    )
                })
            })
        })
        .collect::<Vec<_>>()
        .join(" AND ");
    format!(
        "DELETE FROM {} WHERE {where_clause}",
        quote_qualified(driver, schema, table)
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplySummary {
    pub statements: usize,
    pub duration_ms: u64,
}

pub async fn apply_structure(
    target: &Session,
    request: &StructureSyncRequest,
    plan: &StructurePlan,
    progress: &mut (dyn FnMut(Progress) + Send),
) -> Result<ApplySummary> {
    let started = Instant::now();
    let total = plan.statements.len();
    for (index, statement) in plan.statements.iter().enumerate() {
        target
            .execute_statement(&request.target_database, statement)
            .await
            .with_context(|| format!("statement {} failed: {}", index + 1, short(statement)))?;
        progress(Progress {
            current: index as u64 + 1,
            total: Some(total as u64),
            message: format!("Applied {}/{} statements", index + 1, total),
        });
    }
    Ok(ApplySummary {
        statements: total,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

fn short(statement: &str) -> String {
    let line = statement.lines().next().unwrap_or(statement).trim();
    if line.chars().count() > 140 {
        format!("{}…", line.chars().take(140).collect::<String>())
    } else {
        line.to_string()
    }
}
