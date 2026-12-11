//! Best-effort DDL generation and cross-engine type mapping.

use crate::model::{ColumnDef, Driver, IndexDef};
use crate::sql::{quote_ident, quote_qualified, quote_string};

/// Map a source column type into something the target engine understands.
pub fn map_type(from: Driver, target: Driver, column: &ColumnDef) -> String {
    if from == target {
        return column.raw_type.clone();
    }
    let raw = column.raw_type.to_ascii_lowercase();
    let base = column
        .data_type
        .to_ascii_lowercase()
        .split('(')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();

    match target {
        Driver::Sqlite => {
            match base.as_str() {
                "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "int2"
                | "int4" | "int8" | "serial" | "bigserial" | "boolean" | "bool" | "bit"
                | "year" => "INTEGER".to_string(),
                "float" | "double" | "real" | "double precision" | "numeric" | "decimal"
                | "money" => "REAL".to_string(),
                "blob" | "tinyblob" | "mediumblob" | "longblob" | "bytea" | "binary"
                | "varbinary" => "BLOB".to_string(),
                _ => {
                    if raw.contains("char")
                        || raw.contains("text")
                        || raw.contains("clob")
                        || raw.contains("date")
                        || raw.contains("time")
                        || raw.contains("json")
                        || raw.contains("uuid")
                    {
                        "TEXT".to_string()
                    } else if raw.contains("int") {
                        "INTEGER".to_string()
                    } else if raw.contains("real") || raw.contains("floa") || raw.contains("doub") {
                        "REAL".to_string()
                    } else if raw.contains("blob") || raw.contains("bin") {
                        "BLOB".to_string()
                    } else {
                        "TEXT".to_string()
                    }
                }
            }
        }
        Driver::Mysql => match from {
            Driver::Postgres => match base.as_str() {
                "boolean" | "bool" => "tinyint(1)".to_string(),
                "int2" | "smallint" | "smallserial" => "smallint".to_string(),
                "int4" | "integer" | "serial" => "int".to_string(),
                "int8" | "bigint" | "bigserial" => "bigint".to_string(),
                "numeric" | "decimal" | "money" => raw.replace("numeric", "decimal"),
                "float4" | "real" => "float".to_string(),
                "float8" | "double precision" => "double".to_string(),
                "text" => "longtext".to_string(),
                "bytea" => "longblob".to_string(),
                "timestamp" | "timestamp without time zone" => "datetime".to_string(),
                "timestamptz" | "timestamp with time zone" => "datetime".to_string(),
                "date" => "date".to_string(),
                "time" | "time without time zone" | "time with time zone" => "time".to_string(),
                "json" | "jsonb" => "json".to_string(),
                "uuid" => "char(36)".to_string(),
                "character varying" => {
                    if let Some(len) = between(&raw, '(', ')') {
                        format!("varchar({len})")
                    } else {
                        "longtext".to_string()
                    }
                }
                "character" => {
                    if let Some(len) = between(&raw, '(', ')') {
                        format!("char({len})")
                    } else {
                        "char(1)".to_string()
                    }
                }
                _ => {
                    if raw.ends_with("[]") || base == "array" {
                        "json".to_string()
                    } else if raw.contains("char") {
                        "longtext".to_string()
                    } else {
                        "longtext".to_string()
                    }
                }
            },
            Driver::Sqlite => match base.as_str() {
                "integer" | "int" => "bigint".to_string(),
                "real" | "double" | "float" => "double".to_string(),
                "blob" => "longblob".to_string(),
                "numeric" | "decimal" => "decimal(38,10)".to_string(),
                "boolean" | "bool" => "tinyint(1)".to_string(),
                _ => {
                    if raw.contains("char") {
                        "longtext".to_string()
                    } else if raw.contains("date") || raw.contains("time") {
                        "datetime".to_string()
                    } else {
                        "longtext".to_string()
                    }
                }
            },
            Driver::Mysql => column.raw_type.clone(),
        },
        Driver::Postgres => match from {
            Driver::Mysql => {
                let unsigned = raw.contains("unsigned");
                let mut mapped = match base.as_str() {
                    "tinyint" | "bool" | "boolean" => {
                        if raw.contains("tinyint(1)") {
                            "boolean".to_string()
                        } else {
                            "smallint".to_string()
                        }
                    }
                    "smallint" => "smallint".to_string(),
                    "mediumint" | "int" | "integer" => "integer".to_string(),
                    "bigint" => "bigint".to_string(),
                    "decimal" | "numeric" => raw.replace("unsigned", "").trim().to_string(),
                    "float" => "real".to_string(),
                    "double" | "double precision" => "double precision".to_string(),
                    "bit" => "bit varying".to_string(),
                    "date" => "date".to_string(),
                    "datetime" | "timestamp" => "timestamp".to_string(),
                    "time" => "time".to_string(),
                    "year" => "integer".to_string(),
                    "json" | "jsonb" => "jsonb".to_string(),
                    "enum" | "set" => "text".to_string(),
                    "tinyblob" | "blob" | "mediumblob" | "longblob" | "binary" | "varbinary" => {
                        "bytea".to_string()
                    }
                    "tinytext" | "text" | "mediumtext" | "longtext" => "text".to_string(),
                    "varchar" | "char" | "character varying" | "character" => {
                        if let Some(len) = between(&raw, '(', ')') {
                            if base.starts_with("char") && !base.starts_with("varchar") {
                                format!("char({len})")
                            } else {
                                format!("varchar({len})")
                            }
                        } else {
                            "text".to_string()
                        }
                    }
                    _ => {
                        if raw.contains("int") {
                            "bigint".to_string()
                        } else if raw.contains("char") || raw.contains("text") {
                            "text".to_string()
                        } else {
                            "text".to_string()
                        }
                    }
                };
                if unsigned && (mapped == "smallint" || mapped == "integer" || mapped == "bigint") {
                    mapped = "bigint".to_string();
                }
                mapped
            }
            Driver::Sqlite => match base.as_str() {
                "integer" | "int" => "bigint".to_string(),
                "real" | "double" | "float" => "double precision".to_string(),
                "blob" => "bytea".to_string(),
                "numeric" | "decimal" => "numeric".to_string(),
                "boolean" | "bool" => "boolean".to_string(),
                _ => {
                    if raw.contains("char") {
                        "text".to_string()
                    } else if raw.contains("date") || raw.contains("time") {
                        "timestamp".to_string()
                    } else {
                        "text".to_string()
                    }
                }
            },
            Driver::Postgres => column.raw_type.clone(),
        },
    }
}

fn between(raw: &str, open: char, close: char) -> Option<String> {
    let start = raw.find(open)?;
    let end = raw[start..].find(close)?;
    Some(raw[start + 1..start + end].to_string())
}

fn is_integer_like(column: &ColumnDef) -> bool {
    let t = format!(
        "{} {}",
        column.data_type.to_ascii_lowercase(),
        column.raw_type.to_ascii_lowercase()
    );
    t.contains("int") || t.contains("serial")
}

fn safe_default(from: Driver, target: Driver, column: &ColumnDef) -> Option<String> {
    if column.is_auto_increment {
        return None;
    }
    let value = column.default.as_deref()?.trim();
    if value.is_empty() || value.eq_ignore_ascii_case("null") {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    if lower.contains("nextval(") {
        return None;
    }
    if from == target {
        return Some(value.to_string());
    }
    // Cross-engine defaults are only safe when they are plain literals.
    if value.starts_with('\'') && value.ends_with('\'') {
        return Some(value.to_string());
    }
    if value.parse::<f64>().is_ok()
        || matches!(
            lower.as_str(),
            "true"
                | "false"
                | "current_timestamp"
                | "current_timestamp()"
                | "current_date"
                | "current_date()"
                | "current_time"
                | "current_time()"
        )
    {
        return Some(value.to_string());
    }
    None
}

fn column_definition(
    source: Driver,
    target: Driver,
    column: &ColumnDef,
    inline_pk: bool,
) -> String {
    let mut out = format!(
        "{} {}",
        quote_ident(target, &column.name),
        map_type(source, target, column)
    );

    if target == Driver::Sqlite && inline_pk {
        out.push_str(" PRIMARY KEY");
        if column.is_auto_increment {
            out.push_str(" AUTOINCREMENT");
        }
    } else if target == Driver::Mysql && column.is_auto_increment {
        out.push_str(" AUTO_INCREMENT");
    } else if target == Driver::Postgres && column.is_auto_increment && is_integer_like(column) {
        out.push_str(" GENERATED BY DEFAULT AS IDENTITY");
    }

    if !column.nullable && !(target == Driver::Sqlite && inline_pk) {
        out.push_str(" NOT NULL");
    }

    if let Some(default) = safe_default(source, target, column) {
        out.push_str(" DEFAULT ");
        out.push_str(&default);
    }

    if target == Driver::Mysql {
        if let Some(comment) = &column.comment {
            if !comment.is_empty() {
                out.push_str(" COMMENT ");
                out.push_str(&quote_string(target, comment));
            }
        }
    }

    out
}

/// Build a CREATE TABLE script for a target engine.
pub fn create_table_sql(
    source: Driver,
    target: Driver,
    schema: &str,
    table: &str,
    columns: &[ColumnDef],
    indexes: &[IndexDef],
    if_not_exists: bool,
) -> String {
    if columns.is_empty() {
        return format!("-- skipped empty table {table}\n");
    }

    let pk: Vec<&ColumnDef> = columns.iter().filter(|c| c.is_primary_key).collect();
    let single_integer_pk = target == Driver::Sqlite && pk.len() == 1 && is_integer_like(pk[0]);

    let mut defs = Vec::with_capacity(columns.len() + 1);
    for column in columns {
        let inline_pk = single_integer_pk && column.is_primary_key;
        defs.push(column_definition(source, target, column, inline_pk));
    }
    if !pk.is_empty() && !single_integer_pk {
        defs.push(format!(
            "PRIMARY KEY ({})",
            pk.iter()
                .map(|c| quote_ident(target, &c.name))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    let mut out = format!(
        "CREATE TABLE {}{} (\n  {}\n);\n",
        if if_not_exists { "IF NOT EXISTS " } else { "" },
        quote_qualified(target, schema, table),
        defs.join(",\n  ")
    );

    if target == Driver::Postgres {
        for column in columns {
            if let Some(comment) = &column.comment {
                if !comment.is_empty() {
                    out.push_str(&format!(
                        "COMMENT ON COLUMN {}.{} IS {};\n",
                        quote_qualified(target, schema, table),
                        quote_ident(target, &column.name),
                        quote_string(target, comment)
                    ));
                }
            }
        }
    }

    for index in indexes {
        if index.primary {
            continue;
        }
        if source == target {
            if let Some(ddl) = &index.ddl {
                out.push_str(ddl);
                out.push_str(";\n");
                continue;
            }
        }
        if index.columns.is_empty() {
            continue;
        }
        out.push_str(&format!(
            "CREATE {}INDEX {} ON {} ({});\n",
            if index.unique { "UNIQUE " } else { "" },
            quote_ident(target, &index.name),
            quote_qualified(target, schema, table),
            index
                .columns
                .iter()
                .map(|c| quote_ident(target, c))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    out
}

#[derive(Debug, Clone)]
pub enum ColumnChange {
    Add(ColumnDef),
    Drop(ColumnDef),
    Modify { before: ColumnDef, after: ColumnDef },
}

/// Generate ALTER statements. SQLite only supports ADD COLUMN; other changes
/// are reported as comments so the user can rebuild the table manually.
pub fn alter_table_sql(
    source: Driver,
    target: Driver,
    schema: &str,
    table: &str,
    changes: &[ColumnChange],
) -> (Vec<String>, Vec<String>) {
    let mut statements = Vec::new();
    let mut warnings = Vec::new();
    let qualified = quote_qualified(target, schema, table);

    for change in changes {
        match change {
            ColumnChange::Add(column) => {
                let definition = column_definition(source, target, column, false);
                statements.push(format!("ALTER TABLE {qualified} ADD COLUMN {definition};"));
            }
            ColumnChange::Drop(column) => {
                if target == Driver::Sqlite {
                    warnings.push(format!(
                        "SQLite cannot drop column '{}' directly; rebuild the table instead.",
                        column.name
                    ));
                } else {
                    statements.push(format!(
                        "ALTER TABLE {qualified} DROP COLUMN {};",
                        quote_ident(target, &column.name)
                    ));
                }
            }
            ColumnChange::Modify { before, after } => match target {
                Driver::Mysql => {
                    statements.push(format!(
                        "ALTER TABLE {qualified} MODIFY COLUMN {};",
                        column_definition(source, target, after, false)
                    ));
                }
                Driver::Postgres => {
                    let col = quote_ident(target, &after.name);
                    let new_type = map_type(source, target, after);
                    statements.push(format!(
                        "ALTER TABLE {qualified} ALTER COLUMN {col} TYPE {new_type} USING {col}::{new_type};"
                    ));
                    statements.push(format!(
                        "ALTER TABLE {qualified} ALTER COLUMN {col} {};",
                        if after.nullable {
                            "DROP NOT NULL"
                        } else {
                            "SET NOT NULL"
                        }
                    ));
                    match safe_default(source, target, after) {
                        Some(default) => statements.push(format!(
                            "ALTER TABLE {qualified} ALTER COLUMN {col} SET DEFAULT {default};"
                        )),
                        None => statements.push(format!(
                            "ALTER TABLE {qualified} ALTER COLUMN {col} DROP DEFAULT;"
                        )),
                    }
                    let _ = before;
                }
                Driver::Sqlite => {
                    warnings.push(format!(
                        "SQLite cannot change column '{}' in place; rebuild the table instead.",
                        after.name
                    ));
                }
            },
        }
    }

    (statements, warnings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ColumnDef;

    fn column(name: &str, raw: &str, data: &str, pk: bool) -> ColumnDef {
        ColumnDef {
            name: name.to_string(),
            raw_type: raw.to_string(),
            data_type: data.to_string(),
            nullable: !pk,
            default: None,
            is_primary_key: pk,
            is_auto_increment: false,
            comment: None,
            ordinal: 1,
        }
    }

    #[test]
    fn maps_mysql_to_postgres() {
        let c = column("id", "int unsigned", "int", true);
        assert_eq!(map_type(Driver::Mysql, Driver::Postgres, &c), "bigint");
        let c = column("name", "varchar(120)", "varchar", false);
        assert_eq!(
            map_type(Driver::Mysql, Driver::Postgres, &c),
            "varchar(120)"
        );
    }

    #[test]
    fn creates_sqlite_table_with_rowid_pk() {
        let c = column("id", "INTEGER", "integer", true);
        let sql = create_table_sql(
            Driver::Sqlite,
            Driver::Sqlite,
            "main",
            "users",
            &[c],
            &[],
            true,
        );
        assert!(sql.contains("\"id\" INTEGER PRIMARY KEY"));
    }
}
