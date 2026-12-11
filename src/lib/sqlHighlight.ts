import type { Driver } from "../types";

export type SqlTokenKind =
  | "keyword"
  | "type"
  | "database"
  | "table"
  | "alias"
  | "column"
  | "function"
  | "string"
  | "number"
  | "comment"
  | "operator"
  | "ident"
  | "plain";

export interface SqlToken {
  kind: SqlTokenKind;
  text: string;
}

export interface SqlHighlightContext {
  driver: Driver;
  databases: Set<string>;
  schemas: Set<string>;
  tables: Set<string>;
  columns: Set<string>;
  aliases: Set<string>;
}

export const COMMON_KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "OUTER",
  "ON",
  "AS",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "LIKE",
  "BETWEEN",
  "EXISTS",
  "GROUP",
  "BY",
  "ORDER",
  "ASC",
  "DESC",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "UNION",
  "ALL",
  "DISTINCT",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "TABLE",
  "VIEW",
  "INDEX",
  "IF",
  "ALTER",
  "DROP",
  "ADD",
  "COLUMN",
  "RENAME",
  "TO",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "UNIQUE",
  "DEFAULT",
  "CHECK",
  "CONSTRAINT",
  "WITH",
  "RECURSIVE",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "TRANSACTION",
  "TRUNCATE",
  "EXPLAIN",
  "USING",
  "SCHEMA",
  "DATABASE",
  "OVER",
  "PARTITION",
  "WINDOW",
]);

export const SQL_TYPES = new Set([
  "INT",
  "INTEGER",
  "BIGINT",
  "SMALLINT",
  "TINYINT",
  "MEDIUMINT",
  "VARCHAR",
  "NVARCHAR",
  "CHAR",
  "TEXT",
  "TINYTEXT",
  "MEDIUMTEXT",
  "LONGTEXT",
  "DECIMAL",
  "NUMERIC",
  "FLOAT",
  "DOUBLE",
  "REAL",
  "BOOLEAN",
  "BOOL",
  "BIT",
  "DATE",
  "DATETIME",
  "TIMESTAMP",
  "TIMESTAMPTZ",
  "TIME",
  "YEAR",
  "BLOB",
  "LONGBLOB",
  "BYTEA",
  "BINARY",
  "VARBINARY",
  "JSON",
  "JSONB",
  "UUID",
  "SERIAL",
  "BIGSERIAL",
  "ENUM",
  "SET",
  "CLOB",
]);

export const DRIVER_KEYWORDS: Record<Driver, Set<string>> = {
  sqlite: new Set([
    "PRAGMA",
    "AUTOINCREMENT",
    "GLOB",
    "VACUUM",
    "REINDEX",
    "ATTACH",
    "DETACH",
    "QUERY",
    "PLAN",
    "CONFLICT",
    "REPLACE",
    "ABORT",
    "FAIL",
    "IGNORE",
    "WITHOUT",
    "ROWID",
    "STRICT",
    "RETURNING",
    "UPSERT",
  ]),
  mysql: new Set([
    "AUTO_INCREMENT",
    "ENGINE",
    "CHARSET",
    "COLLATE",
    "SHOW",
    "DESCRIBE",
    "DESC",
    "DELIMITER",
    "DEFINER",
    "TRIGGER",
    "PROCEDURE",
    "FUNCTION",
    "EVENT",
    "MODIFY",
    "CHANGE",
    "UNSIGNED",
    "ZEROFILL",
    "REPLACE",
    "USE",
    "LOCK",
    "UNLOCK",
    "DUPLICATE",
    "STRAIGHT_JOIN",
    "RLIKE",
    "REGEXP",
    "FORCE",
    "IGNORE",
    "SQL_CALC_FOUND_ROWS",
    "AFTER",
    "BEFORE",
    "EACH",
    "ROW",
  ]),
  postgres: new Set([
    "ILIKE",
    "SIMILAR",
    "RETURNING",
    "CONFLICT",
    "DO",
    "NOTHING",
    "MATERIALIZED",
    "LATERAL",
    "NULLS",
    "FIRST",
    "LAST",
    "FILTER",
    "WITHIN",
    "GENERATE_SERIES",
    "UNNEST",
    "ARRAY",
    "CASCADE",
    "RESTRICT",
    "ANALYZE",
    "VACUUM",
    "REINDEX",
    "TEMP",
    "TEMPORARY",
    "UNLOGGED",
    "ONLY",
  ]),
};

export const COMMON_FUNCTIONS = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COALESCE",
  "IFNULL",
  "NULLIF",
  "CONCAT",
  "SUBSTR",
  "SUBSTRING",
  "LENGTH",
  "LOWER",
  "UPPER",
  "TRIM",
  "LTRIM",
  "RTRIM",
  "ROUND",
  "ABS",
  "CEIL",
  "FLOOR",
  "NOW",
  "DATE",
  "DATETIME",
  "CAST",
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "LEAD",
  "LAG",
]);

export const DRIVER_FUNCTIONS: Record<Driver, Set<string>> = {
  sqlite: new Set([
    "STRFTIME",
    "JULIANDAY",
    "UNIXEPOCH",
    "TYPEOF",
    "GROUP_CONCAT",
    "JSON_EXTRACT",
    "JSON_OBJECT",
    "JSON_ARRAY",
    "JSON_EACH",
    "INSTR",
    "PRINTF",
    "RANDOM",
    "TOTAL",
    "CHANGES",
    "LAST_INSERT_ROWID",
  ]),
  mysql: new Set([
    "DATE_FORMAT",
    "STR_TO_DATE",
    "IF",
    "GROUP_CONCAT",
    "CONCAT_WS",
    "JSON_OBJECT",
    "JSON_ARRAY",
    "JSON_EXTRACT",
    "UNIX_TIMESTAMP",
    "FROM_UNIXTIME",
    "CURDATE",
    "LAST_INSERT_ID",
    "UUID",
    "MD5",
    "SHA2",
    "DATEDIFF",
    "TIMESTAMPDIFF",
  ]),
  postgres: new Set([
    "STRING_AGG",
    "ARRAY_AGG",
    "JSONB_BUILD_OBJECT",
    "JSONB_EXTRACT_PATH_TEXT",
    "TO_CHAR",
    "TO_DATE",
    "DATE_TRUNC",
    "AGE",
    "EXTRACT",
    "GEN_RANDOM_UUID",
    "CURRENT_TIMESTAMP",
    "REGEXP_MATCHES",
    "SPLIT_PART",
  ]),
};

function pushToken(tokens: SqlToken[], kind: SqlTokenKind, text: string) {
  if (!text) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.kind === kind) {
    prev.text += text;
  } else {
    tokens.push({ kind, text });
  }
}

function unquote(raw: string): string {
  if (
    raw.length >= 2 &&
    ((raw.startsWith("`") && raw.endsWith("`")) ||
      (raw.startsWith('"') && raw.endsWith('"')))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

/**
 * Tokenize SQL without altering any character so an overlay `<pre>` matches
 * the underlying `<textarea>` caret position 1:1.
 */
export function tokenizeSqlForHighlight(
  sql: string,
  ctx: SqlHighlightContext,
): SqlToken[] {
  const tokens: SqlToken[] = [];
  const driverKw = DRIVER_KEYWORDS[ctx.driver];
  const driverFn = DRIVER_FUNCTIONS[ctx.driver];
  let i = 0;
  let afterDot = false;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comments: -- or #
    if ((ch === "-" && next === "-") || ch === "#") {
      const start = i;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      pushToken(tokens, "comment", sql.slice(start, i));
      afterDot = false;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
        i += 1;
      }
      i = Math.min(sql.length, i + 2);
      pushToken(tokens, "comment", sql.slice(start, i));
      afterDot = false;
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushToken(tokens, "string", sql.slice(start, i));
      afterDot = false;
      continue;
    }

    // Quoted identifier: `...` or "..."
    if (ch === "`" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      const raw = sql.slice(start, i);
      const lower = unquote(raw).toLowerCase();
      let kind: SqlTokenKind = "ident";
      if (afterDot && ctx.columns.has(lower)) kind = "column";
      else if (afterDot && ctx.tables.has(lower)) kind = "table";
      else if (ctx.tables.has(lower)) kind = "table";
      else if (ctx.aliases.has(lower)) kind = "alias";
      else if (ctx.columns.has(lower)) kind = "column";
      else if (ctx.databases.has(lower) || ctx.schemas.has(lower)) kind = "database";
      pushToken(tokens, kind, raw);
      afterDot = false;
      continue;
    }

    // Whitespace
    if (/\s/.test(ch)) {
      const start = i;
      while (i < sql.length && /\s/.test(sql[i])) i += 1;
      pushToken(tokens, "plain", sql.slice(start, i));
      continue;
    }

    // Numeric literal
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < sql.length && /[0-9.]/.test(sql[i])) i += 1;
      pushToken(tokens, "number", sql.slice(start, i));
      afterDot = false;
      continue;
    }

    // Bare identifier / keyword / type / function
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      const word = sql.slice(start, i);
      const lower = word.toLowerCase();
      const upper = word.toUpperCase();

      let look = i;
      while (look < sql.length && (sql[look] === " " || sql[look] === "\t")) {
        look += 1;
      }
      const followedByParen = sql[look] === "(";

      let kind: SqlTokenKind = "ident";
      if (afterDot && ctx.columns.has(lower)) {
        kind = "column";
      } else if (afterDot && ctx.tables.has(lower)) {
        kind = "table";
      } else if (ctx.tables.has(lower)) {
        kind = "table";
      } else if (ctx.aliases.has(lower)) {
        kind = "alias";
      } else if (ctx.columns.has(lower)) {
        kind = "column";
      } else if (ctx.databases.has(lower) || ctx.schemas.has(lower)) {
        kind = "database";
      } else if (
        followedByParen &&
        (COMMON_FUNCTIONS.has(upper) || driverFn.has(upper))
      ) {
        kind = "function";
      } else if (SQL_TYPES.has(upper)) {
        kind = "type";
      } else if (COMMON_KEYWORDS.has(upper) || driverKw.has(upper)) {
        kind = "keyword";
      }

      pushToken(tokens, kind, word);
      afterDot = false;
      continue;
    }

    // Operators & punctuation
    if (ch === ".") {
      pushToken(tokens, "operator", ".");
      afterDot = true;
      i += 1;
      continue;
    }

    pushToken(tokens, /[(),;=<>!+\-*/%]/.test(ch) ? "operator" : "plain", ch);
    afterDot = false;
    i += 1;
  }

  return tokens;
}
