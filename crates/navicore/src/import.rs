//! Data import from CSV, JSON, NDJSON and SQL scripts.

use std::collections::HashSet;
use std::time::Instant;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use crate::model::*;
use crate::session::Session;
use crate::sql::{
    normalize_sql_statement, quote_cell, quote_ident, quote_qualified, split_statements,
    SqlCompatOptions,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportFormat {
    Csv,
    Json,
    Ndjson,
    Sql,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportRequest {
    pub format: ImportFormat,
    pub input_path: String,
    pub database: String,
    #[serde(default)]
    pub schema: String,
    /// Required for CSV/JSON imports.
    #[serde(default)]
    pub table: String,
    #[serde(default)]
    pub delimiter: Option<String>,
    #[serde(default = "default_true")]
    pub has_header: bool,
    #[serde(default)]
    pub create_table: bool,
    #[serde(default)]
    pub truncate: bool,
    #[serde(default = "default_true")]
    pub empty_as_null: bool,
    #[serde(default)]
    pub batch_size: Option<usize>,
    #[serde(default)]
    pub continue_on_error: bool,
    #[serde(default = "default_true")]
    pub compat_mode: bool,
    #[serde(default = "default_true")]
    pub disable_foreign_keys: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportSummary {
    pub rows: usize,
    pub table: String,
    pub duration_ms: u64,
    pub created_table: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportPreviewResponse {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub inferred_types: Vec<String>,
    pub row_count_preview: usize,
}

#[derive(Debug, Clone)]
enum RawValue {
    Null,
    Bool(bool),
    Int(String),
    Float(String),
    Text(String),
}

impl RawValue {
    fn is_empty(&self) -> bool {
        match self {
            RawValue::Null => true,
            RawValue::Text(value) => value.trim().is_empty(),
            _ => false,
        }
    }
}

pub async fn import(
    session: &Session,
    request: &ImportRequest,
    progress: &mut (dyn FnMut(Progress) + Send),
) -> Result<ImportSummary> {
    let started = Instant::now();
    if request.format == ImportFormat::Sql {
        return import_sql(session, request, progress, started).await;
    }

    if request.table.trim().is_empty() {
        bail!("target table is required for CSV/JSON imports");
    }
    let content = tokio::fs::read_to_string(&request.input_path)
        .await
        .with_context(|| format!("cannot read {}", request.input_path))?;

    let (headers, raw_rows) = match request.format {
        ImportFormat::Csv => parse_csv(&content, request)?,
        ImportFormat::Json => parse_json(&content)?,
        ImportFormat::Ndjson => parse_ndjson(&content)?,
        ImportFormat::Sql => unreachable!(),
    };

    if raw_rows.is_empty() {
        bail!("input file contains no data rows");
    }

    let driver = session.driver();
    let mut created_table = false;

    let (target_columns, inferred) = if request.create_table {
        let inferred = infer_columns(&headers, &raw_rows, driver);
        let ddl = create_table_from_inferred(driver, &request.schema, &request.table, &inferred);
        session
            .execute_statement(&request.database, &ddl)
            .await
            .with_context(|| format!("cannot create table {}", request.table))?;
        created_table = true;
        (
            inferred.iter().map(|c| c.name.clone()).collect::<Vec<_>>(),
            inferred,
        )
    } else {
        let existing = session
            .table_schema(&request.database, &request.schema, &request.table)
            .await
            .context("cannot read target table schema")?;
        let columns = map_headers_to_table(&headers, &existing.columns, request.has_header)?;
        (
            columns.iter().map(|c| c.name.clone()).collect::<Vec<_>>(),
            columns,
        )
    };

    // Validate header/table mapping before writing anything.
    if !request.create_table {
        let known: HashSet<String> = inferred.iter().map(|c| c.name.clone()).collect();
        for column in &target_columns {
            if !known.contains(column) {
                bail!("column '{column}' does not exist in target table");
            }
        }
    }

    let total = raw_rows.len() as u64;
    progress(Progress {
        current: 0,
        total: Some(total),
        message: format!("Preparing {total} rows"),
    });

    if request.truncate {
        let sql = truncate_sql(driver, &request.schema, &request.table);
        session
            .execute_statement(&request.database, &sql)
            .await
            .context("cannot truncate target table")?;
    }

    let column_defs: Vec<ColumnDef> = inferred.clone();

    let mut cells_by_row: Vec<Vec<Cell>> = Vec::with_capacity(raw_rows.len());
    for raw_row in &raw_rows {
        let mut cells = Vec::with_capacity(column_defs.len());
        for (index, column) in column_defs.iter().enumerate() {
            let value = raw_row.get(index).cloned().unwrap_or(RawValue::Null);
            cells.push(raw_to_cell(value, column, request.empty_as_null));
        }
        cells_by_row.push(cells);
    }

    let batch_size = request.batch_size.unwrap_or(250).clamp(1, 2000);
    let mut imported = 0usize;
    for chunk in cells_by_row.chunks(batch_size) {
        let statement = build_insert(
            driver,
            &request.schema,
            &request.table,
            &target_columns,
            chunk,
        )?;
        session
            .execute_batch(&request.database, &[statement])
            .await
            .with_context(|| {
                format!(
                    "cannot insert rows {}-{}",
                    imported + 1,
                    imported + chunk.len()
                )
            })?;
        imported += chunk.len();
        progress(Progress {
            current: imported as u64,
            total: Some(total),
            message: format!("Imported {imported}/{total} rows"),
        });
    }

    Ok(ImportSummary {
        rows: imported,
        table: request.table.clone(),
        duration_ms: started.elapsed().as_millis() as u64,
        created_table,
        warnings: Vec::new(),
    })
}

/// Preview the first rows of an import file without writing anything.
/// Returns headers, sample rows (as text) and inferred column types.
pub async fn preview_import(
    format: ImportFormat,
    input_path: &str,
    delimiter: Option<&str>,
    has_header: bool,
    preview_rows: usize,
    driver: Driver,
) -> Result<ImportPreviewResponse> {
    let content = tokio::fs::read_to_string(input_path)
        .await
        .with_context(|| format!("cannot read {}", input_path))?;

    let (headers, rows, inferred) = match format {
        ImportFormat::Csv => {
            // Limit content to the first N data rows (+ header) for a quick preview.
            let lines: Vec<&str> = content.lines().collect();
            let take = if has_header {
                lines.len().min(preview_rows + 1)
            } else {
                lines.len().min(preview_rows)
            };
            let preview_content = lines
                .iter()
                .copied()
                .take(take)
                .collect::<Vec<_>>()
                .join("\n");
            let req = ImportRequest {
                format: ImportFormat::Csv,
                input_path: input_path.to_string(),
                database: String::new(),
                schema: String::new(),
                table: String::new(),
                delimiter: delimiter.map(|d| d.to_string()),
                has_header,
                create_table: false,
                truncate: false,
                empty_as_null: true,
                batch_size: None,
                continue_on_error: false,
                compat_mode: true,
                disable_foreign_keys: true,
            };
            let (h, raw_rows) = parse_csv(&preview_content, &req)?;
            let inferred_cols = infer_columns(&h, &raw_rows, driver);
            let rows_text: Vec<Vec<String>> = raw_rows
                .iter()
                .map(|row| row.iter().map(|v| raw_value_to_text(v)).collect())
                .collect();
            let inferred_types: Vec<String> =
                inferred_cols.iter().map(|c| c.raw_type.clone()).collect();
            (h, rows_text, inferred_types)
        }
        ImportFormat::Json => {
            let (h, raw_rows) = parse_json(&content)?;
            let limited: Vec<Vec<RawValue>> = raw_rows.into_iter().take(preview_rows).collect();
            let inferred_cols = infer_columns(&h, &limited, driver);
            let rows_text: Vec<Vec<String>> = limited
                .iter()
                .map(|row| row.iter().map(|v| raw_value_to_text(v)).collect())
                .collect();
            let inferred_types: Vec<String> =
                inferred_cols.iter().map(|c| c.raw_type.clone()).collect();
            (h, rows_text, inferred_types)
        }
        ImportFormat::Ndjson => {
            let lines: Vec<&str> = content
                .lines()
                .filter(|l| !l.trim().is_empty())
                .take(preview_rows)
                .collect();
            let preview_content = lines.join("\n");
            let (h, raw_rows) = parse_ndjson(&preview_content)?;
            let inferred_cols = infer_columns(&h, &raw_rows, driver);
            let rows_text: Vec<Vec<String>> = raw_rows
                .iter()
                .map(|row| row.iter().map(|v| raw_value_to_text(v)).collect())
                .collect();
            let inferred_types: Vec<String> =
                inferred_cols.iter().map(|c| c.raw_type.clone()).collect();
            (h, rows_text, inferred_types)
        }
        ImportFormat::Sql => {
            let (content, mut compat_warnings) = read_sql_file_lossy(input_path).await?;
            let raw_statements = split_statements(&content);
            let mut rows_text = Vec::new();
            for (idx, stmt) in raw_statements.iter().take(preview_rows).enumerate() {
                let (normalized, notes) =
                    normalize_sql_statement(stmt, driver, SqlCompatOptions { enabled: true });
                let status = if normalized.is_none() {
                    notes
                        .first()
                        .cloned()
                        .unwrap_or_else(|| "Skipped directive".to_string())
                } else if notes.is_empty() {
                    "Compatible".to_string()
                } else {
                    notes.join("; ")
                };
                let snippet: String = stmt
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(120)
                    .collect();
                rows_text.push(vec![(idx + 1).to_string(), snippet, status]);
                compat_warnings.extend(notes);
            }
            (
                vec![
                    "#".to_string(),
                    "Statement".to_string(),
                    "Compatibility".to_string(),
                ],
                rows_text,
                vec![
                    "INT".to_string(),
                    "SQL".to_string(),
                    "TEXT".to_string(),
                ],
            )
        }
    };

    let row_count = rows.len();
    Ok(ImportPreviewResponse {
        headers,
        rows,
        inferred_types: inferred,
        row_count_preview: row_count,
    })
}

fn raw_value_to_text(value: &RawValue) -> String {
    match value {
        RawValue::Null => "NULL".to_string(),
        RawValue::Bool(v) => v.to_string(),
        RawValue::Int(v) => v.clone(),
        RawValue::Float(v) => v.clone(),
        RawValue::Text(v) => v.clone(),
    }
}

async fn read_sql_file_lossy(path: &str) -> Result<(String, Vec<String>)> {
    let mut bytes = tokio::fs::read(path)
        .await
        .with_context(|| format!("cannot read {path}"))?;
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        bytes.drain(..3);
    }
    match String::from_utf8(bytes) {
        Ok(text) => Ok((text, Vec::new())),
        Err(err) => {
            let raw = err.into_bytes();
            let decoded: String = raw.into_iter().map(char::from).collect();
            Ok((
                decoded,
                vec!["File was not valid UTF-8; decoded using Latin1 (ISO-8859-1) fallback.".to_string()],
            ))
        }
    }
}

async fn import_sql(
    session: &Session,
    request: &ImportRequest,
    progress: &mut (dyn FnMut(Progress) + Send),
    started: Instant,
) -> Result<ImportSummary> {
    let (content, mut warnings) = read_sql_file_lossy(&request.input_path).await?;
    let raw_statements = split_statements(&content);
    if raw_statements.is_empty() {
        bail!("SQL file contains no statements");
    }

    let driver = session.driver();
    let opts = SqlCompatOptions {
        enabled: request.compat_mode,
    };
    let mut prepared = Vec::with_capacity(raw_statements.len());
    let mut seen_compat_warnings: HashSet<String> = warnings.iter().cloned().collect();

    for raw_stmt in raw_statements {
        let (normalized, stmt_warnings) = normalize_sql_statement(&raw_stmt, driver, opts);
        for w in stmt_warnings {
            if seen_compat_warnings.insert(w.clone()) {
                warnings.push(w);
            }
        }
        if let Some(sql) = normalized {
            prepared.push(sql);
        }
    }

    if prepared.is_empty() {
        bail!("SQL file contains no executable statements for this driver");
    }

    if request.truncate && !request.table.trim().is_empty() {
        let sql = truncate_sql(driver, &request.schema, &request.table);
        session
            .execute_statement(&request.database, &sql)
            .await
            .context("cannot truncate target table")?;
    }

    let (executed_ok, exec_warnings) = session
        .execute_sql_import(
            &request.database,
            prepared,
            request.disable_foreign_keys,
            request.continue_on_error,
            progress,
        )
        .await?;
    warnings.extend(exec_warnings);

    Ok(ImportSummary {
        rows: executed_ok,
        table: request.table.clone(),
        duration_ms: started.elapsed().as_millis() as u64,
        created_table: false,
        warnings,
    })
}

fn delimiter(request: &ImportRequest) -> u8 {
    request
        .delimiter
        .as_deref()
        .and_then(|d| d.as_bytes().first().copied())
        .unwrap_or(b',')
}

fn parse_csv(content: &str, request: &ImportRequest) -> Result<(Vec<String>, Vec<Vec<RawValue>>)> {
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter(request))
        .has_headers(request.has_header)
        .flexible(true)
        .from_reader(content.as_bytes());

    let headers: Vec<String> = if request.has_header {
        sanitize_headers(
            reader
                .headers()
                .context("cannot read CSV header")?
                .iter()
                .map(|h| h.to_string())
                .collect(),
        )
    } else {
        let first = reader
            .records()
            .next()
            .transpose()
            .context("cannot read CSV data")?;
        let width = first.as_ref().map(|r| r.len()).unwrap_or(0);
        let headers = (1..=width)
            .map(|i| format!("column_{i}"))
            .collect::<Vec<_>>();
        // Re-open so the first record is not lost.
        let mut all_reader = csv::ReaderBuilder::new()
            .delimiter(delimiter(request))
            .has_headers(false)
            .flexible(true)
            .from_reader(content.as_bytes());
        let rows = all_reader
            .records()
            .map(|record| {
                let record = record?;
                Ok(record
                    .iter()
                    .map(|value| RawValue::Text(value.to_string()))
                    .collect::<Vec<_>>())
            })
            .collect::<std::result::Result<Vec<_>, csv::Error>>()
            .context("cannot parse CSV")?;
        return Ok((headers, rows));
    };

    let rows = reader
        .records()
        .map(|record| {
            let record = record?;
            Ok(record
                .iter()
                .map(|value| RawValue::Text(value.to_string()))
                .collect::<Vec<_>>())
        })
        .collect::<std::result::Result<Vec<_>, csv::Error>>()
        .context("cannot parse CSV")?;
    Ok((headers, rows))
}

fn parse_json(content: &str) -> Result<(Vec<String>, Vec<Vec<RawValue>>)> {
    let value: JsonValue = serde_json::from_str(content).context("invalid JSON")?;
    let array = match value {
        JsonValue::Array(array) => array,
        _ => bail!("JSON import expects an array of objects"),
    };
    objects_to_rows(array)
}

fn parse_ndjson(content: &str) -> Result<(Vec<String>, Vec<Vec<RawValue>>)> {
    let mut objects = Vec::new();
    for (line_no, line) in content.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let value: JsonValue = serde_json::from_str(line)
            .with_context(|| format!("invalid JSON on line {}", line_no + 1))?;
        if !value.is_object() {
            bail!("line {} is not a JSON object", line_no + 1);
        }
        objects.push(value);
    }
    objects_to_rows(objects)
}

fn objects_to_rows(objects: Vec<JsonValue>) -> Result<(Vec<String>, Vec<Vec<RawValue>>)> {
    let mut headers: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for object in &objects {
        if let JsonValue::Object(map) = object {
            for key in map.keys() {
                if seen.insert(key.clone()) {
                    headers.push(key.clone());
                }
            }
        }
    }
    if headers.is_empty() {
        bail!("JSON objects have no fields");
    }

    let rows = objects
        .iter()
        .map(|object| {
            let map = object.as_object().expect("checked above");
            headers
                .iter()
                .map(|key| map.get(key).map(json_to_raw).unwrap_or(RawValue::Null))
                .collect()
        })
        .collect();
    Ok((headers, rows))
}

fn json_to_raw(value: &JsonValue) -> RawValue {
    match value {
        JsonValue::Null => RawValue::Null,
        JsonValue::Bool(value) => RawValue::Bool(*value),
        JsonValue::Number(number) => {
            if let Some(value) = number.as_i64() {
                RawValue::Int(value.to_string())
            } else if let Some(value) = number.as_u64() {
                RawValue::Int(value.to_string())
            } else {
                RawValue::Float(number.to_string())
            }
        }
        JsonValue::String(value) => RawValue::Text(value.clone()),
        JsonValue::Array(_) | JsonValue::Object(_) => RawValue::Text(value.to_string()),
    }
}

fn sanitize_headers(headers: Vec<String>) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    headers
        .into_iter()
        .enumerate()
        .map(|(index, header)| {
            let mut name = header.trim().to_string();
            if name.is_empty() {
                name = format!("column_{}", index + 1);
            }
            let base = name.clone();
            let mut suffix = 2;
            while !seen.insert(name.clone()) {
                name = format!("{base}_{suffix}");
                suffix += 1;
            }
            name
        })
        .collect()
}

fn map_headers_to_table(
    headers: &[String],
    table_columns: &[ColumnDef],
    has_header: bool,
) -> Result<Vec<ColumnDef>> {
    if table_columns.is_empty() {
        bail!("target table has no columns");
    }
    if !has_header {
        if headers.len() > table_columns.len() {
            bail!(
                "file has {} columns but target table only has {}",
                headers.len(),
                table_columns.len()
            );
        }
        return Ok(table_columns[..headers.len()].to_vec());
    }

    let lookup = |name: &str| {
        table_columns
            .iter()
            .find(|column| column.name.eq_ignore_ascii_case(name))
            .cloned()
            .with_context(|| format!("column '{name}' does not exist in target table"))
    };
    headers.iter().map(|header| lookup(header)).collect()
}

#[derive(Default)]
struct TypeVotes {
    int: usize,
    float: usize,
    bool: usize,
    date: usize,
    timestamp: usize,
    text: usize,
    total: usize,
}

fn infer_columns(headers: &[String], rows: &[Vec<RawValue>], driver: Driver) -> Vec<ColumnDef> {
    let mut votes: Vec<TypeVotes> = (0..headers.len()).map(|_| TypeVotes::default()).collect();
    for row in rows.iter().take(2000) {
        for (index, value) in row.iter().enumerate().take(headers.len()) {
            if value.is_empty() {
                continue;
            }
            let vote = &mut votes[index];
            vote.total += 1;
            match value {
                RawValue::Bool(_) => vote.bool += 1,
                RawValue::Int(_) => vote.int += 1,
                RawValue::Float(_) => vote.float += 1,
                RawValue::Text(text) => {
                    let t = text.trim();
                    if t.parse::<i64>().is_ok() {
                        vote.int += 1;
                    } else if t.parse::<f64>().is_ok() {
                        vote.float += 1;
                    } else if t.eq_ignore_ascii_case("true") || t.eq_ignore_ascii_case("false") {
                        vote.bool += 1;
                    } else if chrono::NaiveDateTime::parse_from_str(t, "%Y-%m-%d %H:%M:%S").is_ok()
                        || chrono::NaiveDateTime::parse_from_str(t, "%Y-%m-%dT%H:%M:%S").is_ok()
                    {
                        vote.timestamp += 1;
                    } else if chrono::NaiveDate::parse_from_str(t, "%Y-%m-%d").is_ok() {
                        vote.date += 1;
                    } else {
                        vote.text += 1;
                    }
                }
                RawValue::Null => {}
            }
        }
    }

    headers
        .iter()
        .enumerate()
        .map(|(index, name)| {
            let vote = &votes[index];
            let (raw_type, data_type) = if vote.total == 0 {
                infer_type(driver, "text")
            } else if vote.int == vote.total {
                infer_type(driver, "int")
            } else if vote.float + vote.int == vote.total && vote.float > 0 {
                infer_type(driver, "float")
            } else if vote.bool == vote.total {
                infer_type(driver, "bool")
            } else if vote.date == vote.total {
                infer_type(driver, "date")
            } else if vote.timestamp == vote.total {
                infer_type(driver, "timestamp")
            } else {
                infer_type(driver, "text")
            };
            ColumnDef {
                name: name.clone(),
                raw_type,
                data_type,
                nullable: true,
                default: None,
                is_primary_key: false,
                is_auto_increment: false,
                comment: None,
                ordinal: index as i64 + 1,
            }
        })
        .collect()
}

fn infer_type(driver: Driver, kind: &str) -> (String, String) {
    let (raw, data) = match driver {
        Driver::Mysql => match kind {
            "int" => ("bigint", "bigint"),
            "float" => ("double", "double"),
            "bool" => ("tinyint(1)", "tinyint"),
            "date" => ("date", "date"),
            "timestamp" => ("datetime", "datetime"),
            _ => ("longtext", "longtext"),
        },
        Driver::Postgres => match kind {
            "int" => ("bigint", "bigint"),
            "float" => ("double precision", "double precision"),
            "bool" => ("boolean", "boolean"),
            "date" => ("date", "date"),
            "timestamp" => ("timestamp", "timestamp"),
            _ => ("text", "text"),
        },
        Driver::Sqlite => match kind {
            "int" => ("INTEGER", "integer"),
            "float" => ("REAL", "real"),
            "bool" => ("INTEGER", "integer"),
            "date" | "timestamp" => ("TEXT", "text"),
            _ => ("TEXT", "text"),
        },
    };
    (raw.to_string(), data.to_string())
}

fn create_table_from_inferred(
    driver: Driver,
    schema: &str,
    table: &str,
    columns: &[ColumnDef],
) -> String {
    let defs = columns
        .iter()
        .map(|column| format!("{} {}", quote_ident(driver, &column.name), column.raw_type))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "CREATE TABLE IF NOT EXISTS {} ({defs})",
        quote_qualified(driver, schema, table)
    )
}

fn truncate_sql(driver: Driver, schema: &str, table: &str) -> String {
    let qualified = quote_qualified(driver, schema, table);
    match driver {
        Driver::Mysql | Driver::Postgres => format!("TRUNCATE TABLE {qualified}"),
        Driver::Sqlite => format!("DELETE FROM {qualified}"),
    }
}

fn raw_to_cell(value: RawValue, column: &ColumnDef, empty_as_null: bool) -> Cell {
    match value {
        RawValue::Null => Cell::null(),
        RawValue::Bool(value) => Cell {
            kind: CellKind::Bool,
            text: value.to_string(),
            truncated: false,
        },
        RawValue::Int(value) => Cell {
            kind: CellKind::Int,
            text: value,
            truncated: false,
        },
        RawValue::Float(value) => Cell {
            kind: CellKind::Float,
            text: value,
            truncated: false,
        },
        RawValue::Text(value) => {
            if empty_as_null && value.trim().is_empty() {
                return Cell::null();
            }
            let t = column.raw_type.to_ascii_lowercase();
            if t.contains("json") {
                return Cell {
                    kind: CellKind::Json,
                    text: value,
                    truncated: false,
                };
            }
            if t.contains("bool") || t.contains("tinyint(1)") {
                if value.eq_ignore_ascii_case("true")
                    || value.eq_ignore_ascii_case("false")
                    || value == "0"
                    || value == "1"
                {
                    return Cell {
                        kind: CellKind::Bool,
                        text: if value == "1" || value.eq_ignore_ascii_case("true") {
                            "true".to_string()
                        } else {
                            "false".to_string()
                        },
                        truncated: false,
                    };
                }
            }
            if t.contains("int") && value.parse::<i64>().is_ok() {
                return Cell {
                    kind: CellKind::Int,
                    text: value,
                    truncated: false,
                };
            }
            if (t.contains("float")
                || t.contains("double")
                || t.contains("decimal")
                || t.contains("numeric")
                || t.contains("real"))
                && value.parse::<f64>().is_ok()
            {
                return Cell {
                    kind: CellKind::Float,
                    text: value,
                    truncated: false,
                };
            }
            if t.contains("blob") || t.contains("bytea") || t.contains("binary") {
                if value.starts_with("0x") {
                    return Cell {
                        kind: CellKind::Bytes,
                        text: value,
                        truncated: false,
                    };
                }
            }
            Cell {
                kind: CellKind::Text,
                text: value,
                truncated: false,
            }
        }
    }
}

pub(crate) fn build_insert(
    driver: Driver,
    schema: &str,
    table: &str,
    columns: &[String],
    rows: &[Vec<Cell>],
) -> Result<String> {
    if columns.is_empty() {
        bail!("no columns to insert");
    }
    let qualified = quote_qualified(driver, schema, table);
    let column_list = columns
        .iter()
        .map(|column| quote_ident(driver, column))
        .collect::<Vec<_>>()
        .join(", ");
    let values = rows
        .iter()
        .map(|row| {
            let cells = columns
                .iter()
                .enumerate()
                .map(|(index, _)| {
                    row.get(index)
                        .map(|cell| quote_cell(driver, cell))
                        .unwrap_or_else(|| "NULL".to_string())
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!("({cells})")
        })
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!(
        "INSERT INTO {qualified} ({column_list}) VALUES {values}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_headers() {
        let headers = sanitize_headers(vec![
            " id ".to_string(),
            "name".to_string(),
            "name".to_string(),
            "".to_string(),
        ]);
        assert_eq!(headers, vec!["id", "name", "name_2", "column_4"]);
    }

    #[test]
    fn maps_json_rows_to_union_of_keys() {
        let data = r#"[{"a":1,"b":"x"},{"b":"y","c":true}]"#;
        let (headers, rows) = parse_json(data).unwrap();
        assert_eq!(headers, vec!["a", "b", "c"]);
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn builds_multi_row_insert() {
        let sql = build_insert(
            Driver::Sqlite,
            "main",
            "t",
            &["a".to_string(), "b".to_string()],
            &[
                vec![Cell::text("x"), Cell::null()],
                vec![Cell::text("y"), Cell::text("z")],
            ],
        )
        .unwrap();
        assert!(sql.contains("(\"a\", \"b\")"));
        assert!(sql.contains("('x', NULL), ('y', 'z')"));
    }
}
