//! Data export: CSV, JSON, NDJSON and SQL.

use std::io::{BufWriter, Write};
use std::time::Instant;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::ddl::create_table_sql;
use crate::model::*;
use crate::session::Session;
use crate::sql::{quote_cell, quote_ident, quote_qualified};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Json,
    Ndjson,
    Sql,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportRequest {
    pub format: ExportFormat,
    pub output_path: String,
    pub database: String,
    #[serde(default)]
    pub schema: String,
    /// Export a table when set, otherwise run `query`.
    #[serde(default)]
    pub table: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub delimiter: Option<String>,
    #[serde(default = "default_true")]
    pub include_header: bool,
    #[serde(default)]
    pub include_create: bool,
    #[serde(default = "default_true")]
    pub pretty: bool,
    #[serde(default)]
    pub null_as_empty: bool,
    #[serde(default)]
    pub limit: Option<usize>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportSummary {
    pub rows: usize,
    pub bytes: u64,
    pub path: String,
    pub duration_ms: u64,
    pub truncated: bool,
}

pub async fn export(
    session: &Session,
    request: &ExportRequest,
    progress: &mut (dyn FnMut(Progress) + Send),
) -> Result<ExportSummary> {
    let started = Instant::now();
    let (columns, rows, truncated) = load_rows(session, request).await?;
    let row_count = rows.len();

    let create_sql = if request.format == ExportFormat::Sql && request.include_create {
        if let Some(table) = request.table.as_deref().filter(|t| !t.is_empty()) {
            let snapshot = session
                .table_schema(&request.database, &request.schema, table)
                .await?;
            Some(create_table_sql(
                session.driver(),
                session.driver(),
                &request.schema,
                table,
                &snapshot.columns,
                &snapshot.indexes,
                true,
            ))
        } else {
            None
        }
    } else {
        None
    };

    progress(Progress {
        current: row_count as u64,
        total: Some(row_count as u64),
        message: format!("Writing {row_count} rows"),
    });

    let request = request.clone();
    let output_path = request.output_path.clone();
    let path = request.output_path.clone();
    let columns_for_task = columns;
    let driver = session.driver();
    let bytes = tokio::task::spawn_blocking(move || -> Result<u64> {
        let file = std::fs::File::create(&path)
            .with_context(|| format!("cannot create output file {path}"))?;
        let mut writer = BufWriter::new(file);
        match request.format {
            ExportFormat::Csv => write_csv(&mut writer, &columns_for_task, &rows, &request)?,
            ExportFormat::Json => write_json(&mut writer, &columns_for_task, &rows, &request)?,
            ExportFormat::Ndjson => write_ndjson(&mut writer, &columns_for_task, &rows, &request)?,
            ExportFormat::Sql => write_sql(
                &mut writer,
                &columns_for_task,
                &rows,
                &request,
                driver,
                create_sql.as_deref(),
            )?,
        }
        writer.flush().context("cannot flush export file")?;
        let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Ok(bytes)
    })
    .await
    .context("export task panicked")??;

    progress(Progress {
        current: row_count as u64,
        total: Some(row_count as u64),
        message: "Export finished".to_string(),
    });

    Ok(ExportSummary {
        rows: row_count,
        bytes,
        path: output_path,
        duration_ms: started.elapsed().as_millis() as u64,
        truncated,
    })
}

async fn load_rows(
    session: &Session,
    request: &ExportRequest,
) -> Result<(Vec<QueryColumn>, Vec<Vec<Cell>>, bool)> {
    if let Some(table) = request.table.as_deref().filter(|t| !t.is_empty()) {
        let snapshot = session
            .table_schema(&request.database, &request.schema, table)
            .await?;
        if request.limit == Some(0) {
            let columns = snapshot
                .columns
                .iter()
                .map(|c| QueryColumn {
                    name: c.name.clone(),
                    type_name: c.raw_type.clone(),
                })
                .collect();
            return Ok((columns, Vec::new(), false));
        }
        let pk: Vec<String> = snapshot
            .primary_key()
            .iter()
            .map(|c| c.name.clone())
            .collect();
        session
            .fetch_all_rows(
                &request.database,
                &request.schema,
                table,
                &pk,
                request.limit,
                0,
                None,
            )
            .await
    } else if let Some(query) = request.query.as_deref().filter(|q| !q.trim().is_empty()) {
        session
            .query_raw(&request.database, query, request.limit, None)
            .await
    } else {
        bail!("choose a table or provide a query to export")
    }
}

fn delimiter(request: &ExportRequest) -> u8 {
    request
        .delimiter
        .as_deref()
        .and_then(|d| d.as_bytes().first().copied())
        .unwrap_or(b',')
}

fn write_csv(
    writer: &mut dyn Write,
    columns: &[QueryColumn],
    rows: &[Vec<Cell>],
    request: &ExportRequest,
) -> Result<()> {
    let mut csv = csv::WriterBuilder::new()
        .delimiter(delimiter(request))
        .from_writer(writer);
    if request.include_header {
        csv.write_record(columns.iter().map(|c| c.name.as_str()))?;
    }
    for row in rows {
        let record: Vec<String> = row
            .iter()
            .map(|cell| match cell.kind {
                CellKind::Null => {
                    if request.null_as_empty {
                        String::new()
                    } else {
                        "NULL".to_string()
                    }
                }
                _ => cell.text.clone(),
            })
            .collect();
        csv.write_record(record)?;
    }
    csv.flush()?;
    Ok(())
}

fn write_json(
    writer: &mut dyn Write,
    columns: &[QueryColumn],
    rows: &[Vec<Cell>],
    request: &ExportRequest,
) -> Result<()> {
    let pretty = request.pretty;
    writer.write_all(b"[")?;
    for (index, row) in rows.iter().enumerate() {
        if index > 0 {
            writer.write_all(b",")?;
        }
        if pretty {
            writer.write_all(b"\n  ")?;
        }
        let value = serde_json::Value::Object(row_object(columns, row));
        if pretty {
            let text = serde_json::to_string_pretty(&value)?;
            writer.write_all(text.replace('\n', "\n  ").as_bytes())?;
        } else {
            writer.write_all(serde_json::to_string(&value)?.as_bytes())?;
        }
    }
    if pretty && !rows.is_empty() {
        writer.write_all(b"\n")?;
    }
    writer.write_all(b"]\n")?;
    Ok(())
}

fn write_ndjson(
    writer: &mut dyn Write,
    columns: &[QueryColumn],
    rows: &[Vec<Cell>],
    _request: &ExportRequest,
) -> Result<()> {
    for row in rows {
        let value = serde_json::Value::Object(row_object(columns, row));
        writer.write_all(serde_json::to_string(&value)?.as_bytes())?;
        writer.write_all(b"\n")?;
    }
    Ok(())
}

fn row_object(columns: &[QueryColumn], row: &[Cell]) -> serde_json::Map<String, serde_json::Value> {
    let mut object = serde_json::Map::with_capacity(columns.len());
    for (column, cell) in columns.iter().zip(row.iter()) {
        object.insert(column.name.clone(), cell_to_json(cell));
    }
    object
}

fn cell_to_json(cell: &Cell) -> serde_json::Value {
    match cell.kind {
        CellKind::Null => serde_json::Value::Null,
        CellKind::Bool => {
            serde_json::Value::Bool(cell.text.eq_ignore_ascii_case("true") || cell.text == "1")
        }
        CellKind::Int => match cell.text.parse::<i64>() {
            Ok(value) => serde_json::Value::Number(value.into()),
            Err(_) => serde_json::Value::String(cell.text.clone()),
        },
        CellKind::Float => match cell.text.parse::<f64>() {
            Ok(value) if value.is_finite() => serde_json::Number::from_f64(value)
                .map(serde_json::Value::Number)
                .unwrap_or(serde_json::Value::Null),
            _ => serde_json::Value::String(cell.text.clone()),
        },
        CellKind::Json => serde_json::from_str(&cell.text)
            .unwrap_or_else(|_| serde_json::Value::String(cell.text.clone())),
        CellKind::Text | CellKind::Temporal | CellKind::Bytes => {
            serde_json::Value::String(cell.text.clone())
        }
    }
}

fn write_sql(
    writer: &mut dyn Write,
    columns: &[QueryColumn],
    rows: &[Vec<Cell>],
    request: &ExportRequest,
    driver: Driver,
    create_sql: Option<&str>,
) -> Result<()> {
    let table_name = request
        .table
        .clone()
        .unwrap_or_else(|| "exported_rows".to_string());
    let qualified = quote_qualified(driver, &request.schema, &table_name);

    writeln!(
        writer,
        "-- NaviCow export ({})",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    )?;

    if let Some(create_sql) = create_sql {
        writer.write_all(create_sql.as_bytes())?;
        if !create_sql.ends_with('\n') {
            writer.write_all(b"\n")?;
        }
    }

    if rows.is_empty() {
        return Ok(());
    }

    let column_list = columns
        .iter()
        .map(|c| quote_ident(driver, &c.name))
        .collect::<Vec<_>>()
        .join(", ");

    for row in rows {
        let values = row
            .iter()
            .map(|cell| quote_cell(driver, cell))
            .collect::<Vec<_>>()
            .join(", ");
        writeln!(
            writer,
            "INSERT INTO {qualified} ({column_list}) VALUES ({values});"
        )?;
    }
    Ok(())
}

pub fn create_statement_for_columns(
    driver: Driver,
    schema: &str,
    table: &str,
    columns: &[ColumnDef],
    indexes: &[IndexDef],
) -> String {
    create_table_sql(driver, driver, schema, table, columns, indexes, true)
}
