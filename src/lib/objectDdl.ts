import type { ColumnDef, Driver, ObjectKind } from "../types";

export function quoteIdent(driver: Driver | string, name: string): string {
  if (driver === "mysql") return `\`${name.replace(/`/g, "``")}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteQualified(
  driver: Driver | string,
  schema: string,
  name: string,
): string {
  if (schema && driver !== "sqlite") {
    return `${quoteIdent(driver, schema)}.${quoteIdent(driver, name)}`;
  }
  return quoteIdent(driver, name);
}

// ---------- Database ----------

export function createDatabaseSql(driver: Driver, name: string): string {
  return `CREATE DATABASE ${quoteIdent(driver, name.trim())}`;
}

export function dropDatabaseSql(driver: Driver, name: string): string {
  return `DROP DATABASE ${quoteIdent(driver, name)}`;
}

// ---------- Fields / Columns ----------

export function addColumnSql(
  driver: Driver | string,
  schema: string,
  table: string,
  col: {
    name: string;
    type: string;
    nullable: boolean;
    defaultValue?: string;
  },
): string {
  const tbl = quoteQualified(driver, schema, table);
  const parts = [
    quoteIdent(driver, col.name.trim()),
    col.type.trim() || "TEXT",
  ];
  if (!col.nullable) parts.push("NOT NULL");
  if (col.defaultValue && col.defaultValue.trim() !== "") {
    parts.push(`DEFAULT ${col.defaultValue.trim()}`);
  }
  return `ALTER TABLE ${tbl} ADD COLUMN ${parts.join(" ")}`;
}

export function editColumnSql(
  driver: Driver | string,
  schema: string,
  table: string,
  orig: ColumnDef,
  next: {
    name: string;
    type: string;
    nullable: boolean;
    defaultValue?: string;
  },
): { statements: string[]; warnings: string[] } {
  const tbl = quoteQualified(driver, schema, table);
  const statements: string[] = [];
  const warnings: string[] = [];
  const nextName = next.name.trim() || orig.name;
  const nextType = next.type.trim() || orig.raw_type;
  const nextDef = next.defaultValue?.trim() ?? "";

  if (nextName !== orig.name) {
    statements.push(
      `ALTER TABLE ${tbl} RENAME COLUMN ${quoteIdent(driver, orig.name)} TO ${quoteIdent(driver, nextName)}`,
    );
  }

  const typeChanged = nextType !== orig.raw_type;
  const nullChanged = next.nullable !== orig.nullable;
  const origDef = orig.default ?? "";
  const defChanged = nextDef !== origDef;

  if (typeChanged || nullChanged || defChanged) {
    const colId = quoteIdent(driver, nextName);
    if (driver === "postgres") {
      if (typeChanged) {
        statements.push(`ALTER TABLE ${tbl} ALTER COLUMN ${colId} TYPE ${nextType}`);
      }
      if (nullChanged) {
        statements.push(
          `ALTER TABLE ${tbl} ALTER COLUMN ${colId} ${next.nullable ? "DROP NOT NULL" : "SET NOT NULL"}`,
        );
      }
      if (defChanged) {
        statements.push(
          nextDef
            ? `ALTER TABLE ${tbl} ALTER COLUMN ${colId} SET DEFAULT ${nextDef}`
            : `ALTER TABLE ${tbl} ALTER COLUMN ${colId} DROP DEFAULT`,
        );
      }
    } else if (driver === "mysql") {
      const defClause = nextDef ? ` DEFAULT ${nextDef}` : "";
      statements.push(
        `ALTER TABLE ${tbl} MODIFY COLUMN ${colId} ${nextType} ${next.nullable ? "NULL" : "NOT NULL"}${defClause}`,
      );
    } else {
      warnings.push(
        "SQLite only supports RENAME COLUMN via ALTER TABLE; changing type, nullable, or default requires recreating the table.",
      );
    }
  }

  return { statements, warnings };
}

export function dropColumnSql(
  driver: Driver | string,
  schema: string,
  table: string,
  colName: string,
): string {
  return `ALTER TABLE ${quoteQualified(driver, schema, table)} DROP COLUMN ${quoteIdent(driver, colName)}`;
}

// ---------- Indexes ----------

export function createIndexSql(
  driver: Driver | string,
  schema: string,
  table: string,
  indexName: string,
  columns: string[],
  unique: boolean,
): string {
  const uniq = unique ? "UNIQUE " : "";
  const tbl = quoteQualified(driver, schema, table);
  const cols = columns.map((c) => quoteIdent(driver, c)).join(", ");
  return `CREATE ${uniq}INDEX ${quoteIdent(driver, indexName.trim())} ON ${tbl} (${cols})`;
}

export function dropIndexSql(
  driver: Driver | string,
  schema: string,
  table: string,
  indexName: string,
): string {
  if (driver === "mysql") {
    return `DROP INDEX ${quoteIdent(driver, indexName)} ON ${quoteQualified(driver, schema, table)}`;
  }
  return `DROP INDEX ${quoteQualified(driver, schema, indexName)}`;
}

// ---------- Views ----------

export function createViewSql(
  driver: Driver | string,
  schema: string,
  name: string,
  selectSql: string,
): string {
  return `CREATE VIEW ${quoteQualified(driver, schema, name.trim())} AS\n${selectSql.trim()}`;
}

export function replaceViewSql(
  driver: Driver | string,
  schema: string,
  name: string,
  selectSql: string,
): string[] {
  const qualified = quoteQualified(driver, schema, name.trim());
  if (driver === "sqlite") {
    return [
      `DROP VIEW IF EXISTS ${qualified}`,
      `CREATE VIEW ${qualified} AS\n${selectSql.trim()}`,
    ];
  }
  return [`CREATE OR REPLACE VIEW ${qualified} AS\n${selectSql.trim()}`];
}

// ---------- Triggers ----------

export function createTriggerSql(
  driver: Driver | string,
  schema: string,
  params: {
    name: string;
    table: string;
    timing: "BEFORE" | "AFTER";
    event: "INSERT" | "UPDATE" | "DELETE";
    body: string;
  },
): string {
  const trg = quoteQualified(driver, schema, params.name.trim());
  const tbl = quoteQualified(driver, schema, params.table);
  const body = params.body.trim() || "-- trigger body";
  if (driver === "postgres") {
    return `CREATE TRIGGER ${quoteIdent(driver, params.name.trim())}\n${params.timing} ${params.event} ON ${tbl}\nFOR EACH ROW\nEXECUTE FUNCTION ${body}`;
  }
  return `CREATE TRIGGER ${trg}\n${params.timing} ${params.event} ON ${tbl}\nFOR EACH ROW\nBEGIN\n  ${body}\nEND`;
}

// ---------- Functions / Procedures / Sequences ----------

export function functionStarterTemplate(
  driver: Driver,
  kind: "function" | "procedure",
  schema: string,
  name: string,
): string {
  const qName = quoteQualified(driver, schema, name || "my_routine");
  if (driver === "postgres") {
    if (kind === "procedure") {
      return `CREATE OR REPLACE PROCEDURE ${qName}()\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  -- procedure body\nEND;\n$$`;
    }
    return `CREATE OR REPLACE FUNCTION ${qName}()\nRETURNS integer\nLANGUAGE sql\nAS $$\n  SELECT 1;\n$$`;
  }
  if (kind === "procedure") {
    return `CREATE PROCEDURE ${qName}()\nBEGIN\n  SELECT 1;\nEND`;
  }
  return `CREATE FUNCTION ${qName}() RETURNS INT DETERMINISTIC\nBEGIN\n  RETURN 1;\nEND`;
}

export function createSequenceSql(
  driver: Driver,
  schema: string,
  name: string,
): string {
  return `CREATE SEQUENCE ${quoteQualified(driver, schema, name.trim())}`;
}

export function dropObjectSql(
  driver: Driver | string,
  schema: string,
  obj: { name: string; kind: ObjectKind },
  triggerTable?: string,
): string {
  const qualified = quoteQualified(driver, schema, obj.name);
  switch (obj.kind) {
    case "table":
      return `DROP TABLE ${qualified}`;
    case "view":
      return `DROP VIEW ${qualified}`;
    case "materialized_view":
      return `DROP MATERIALIZED VIEW ${qualified}`;
    case "function":
      return `DROP FUNCTION ${qualified}`;
    case "procedure":
      return `DROP PROCEDURE ${qualified}`;
    case "trigger":
      if (driver === "postgres" && triggerTable) {
        return `DROP TRIGGER ${quoteIdent(driver, obj.name)} ON ${quoteQualified(driver, schema, triggerTable)}`;
      }
      return `DROP TRIGGER ${qualified}`;
    case "sequence":
      return `DROP SEQUENCE ${qualified}`;
  }
}

// ---------- Table Maintenance ----------

export function emptyTableSql(
  driver: Driver | string,
  schema: string,
  table: string,
): string {
  return `DELETE FROM ${quoteQualified(driver, schema, table)}`;
}

export function truncateTableSql(
  driver: Driver | string,
  schema: string,
  table: string,
): string {
  const qualified = quoteQualified(driver, schema, table);
  if (driver === "sqlite") {
    return `DELETE FROM ${qualified}`;
  }
  return `TRUNCATE TABLE ${qualified}`;
}

export function duplicateTableSql(
  driver: Driver | string,
  schema: string,
  sourceTable: string,
  targetTable: string,
  withData: boolean,
): string[] {
  const src = quoteQualified(driver, schema, sourceTable);
  const dst = quoteQualified(driver, schema, targetTable.trim());
  if (driver === "mysql") {
    const create = `CREATE TABLE ${dst} LIKE ${src}`;
    return withData ? [create, `INSERT INTO ${dst} SELECT * FROM ${src}`] : [create];
  }
  if (driver === "postgres") {
    const create = `CREATE TABLE ${dst} (LIKE ${src} INCLUDING ALL)`;
    return withData ? [create, `INSERT INTO ${dst} SELECT * FROM ${src}`] : [create];
  }
  return withData
    ? [`CREATE TABLE ${dst} AS SELECT * FROM ${src}`]
    : [`CREATE TABLE ${dst} AS SELECT * FROM ${src} WHERE 0`];
}
