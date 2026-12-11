import type { TableSchema } from "../types";

export interface SqlDiagnostic {
  line: number;
  column: number;
  offset: number;
  severity: "error" | "warning";
  message: string;
}

export interface SqlSymbol {
  name: string;
  kind: "cte" | "alias" | "table_ddl";
  targetTable?: string;
  offset: number;
  line: number;
}

export interface SymbolInfo {
  title: string;
  subtitle: string;
  detail: string;
  tableToLoad?: string;
}

const SQL_KEYWORDS = new Set([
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
  "GROUP",
  "BY",
  "ORDER",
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
  "ALTER",
  "DROP",
  "INDEX",
  "WITH",
  "RECURSIVE",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "EXISTS",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "DEFAULT",
  "USING",
  "RETURNING",
]);

const KEYWORD_DOCS: Record<string, string> = {
  SELECT: "Retrieve rows from one or more tables or expressions.",
  FROM: "Specify source tables, views, or subqueries.",
  WHERE: "Filter rows matching a boolean predicate.",
  JOIN: "Combine rows from two tables based on a related column.",
  GROUP: "Group rows sharing common column values for aggregation.",
  ORDER: "Sort the result set ascending (ASC) or descending (DESC).",
  HAVING: "Filter grouped rows after GROUP BY aggregation.",
  WITH: "Define Common Table Expressions (CTEs) scoped to the query.",
  INSERT: "Insert new rows into a target table.",
  UPDATE: "Modify existing rows in a table; pair with WHERE for safety.",
  DELETE: "Remove rows from a table; pair with WHERE for safety.",
  CREATE: "Create a new table, view, or index.",
  ALTER: "Modify an existing table structure.",
  DROP: "Permanently remove a database object.",
  LIMIT: "Restrict the maximum number of returned rows.",
  UNION: "Combine result sets of two or more SELECT statements.",
  DISTINCT: "Eliminate duplicate rows from the result set.",
  INDEX: "Create or reference an index for faster lookups.",
};

function offsetToLineCol(sql: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastBreak = -1;
  const bounded = Math.min(offset, sql.length);
  for (let i = 0; i < bounded; i += 1) {
    if (sql[i] === "\n") {
      line += 1;
      lastBreak = i;
    }
  }
  return { line, column: bounded - lastBreak };
}

/** Return identifier token [A-Za-z_][A-Za-z0-9_]* at the given cursor offset. */
export function wordAtOffset(
  sql: string,
  offset: number,
): { word: string; start: number; end: number; qualifier?: string } | null {
  const isIdentChar = (ch: string) => /[A-Za-z0-9_]/.test(ch);
  let start = Math.min(Math.max(0, offset), sql.length);
  let end = start;

  if (start > 0 && !isIdentChar(sql[start] ?? "") && isIdentChar(sql[start - 1])) {
    start -= 1;
    end = start;
  }

  while (start > 0 && isIdentChar(sql[start - 1])) start -= 1;
  while (end < sql.length && isIdentChar(sql[end])) end += 1;

  const word = sql.slice(start, end);
  if (!word || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) return null;

  let qualifier: string | undefined;
  if (start >= 2 && sql[start - 1] === ".") {
    let qStart = start - 1;
    while (qStart > 0 && isIdentChar(sql[qStart - 1])) qStart -= 1;
    const rawQual = sql.slice(qStart, start - 1);
    if (rawQual && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawQual)) {
      qualifier = rawQual;
    }
  }

  return { word, start, end, qualifier };
}

/** Extract local CTEs, table aliases, and CREATE TABLE declarations. */
export function extractSqlSymbols(sql: string): SqlSymbol[] {
  const symbols: SqlSymbol[] = [];
  const seen = new Set<string>();

  const addSymbol = (sym: SqlSymbol) => {
    const key = `${sym.kind}:${sym.name.toLowerCase()}:${sym.offset}`;
    if (seen.has(key)) return;
    seen.add(key);
    symbols.push(sym);
  };

  // CTE: WITH [RECURSIVE] cte_name AS (  or  , cte_name AS (
  const cteRegex = /(?:WITH(?:\s+RECURSIVE)?|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = cteRegex.exec(sql)) !== null) {
    const name = match[1];
    if (SQL_KEYWORDS.has(name.toUpperCase())) continue;
    const nameOffset = match.index + match[0].indexOf(name);
    addSymbol({
      name,
      kind: "cte",
      offset: nameOffset,
      line: offsetToLineCol(sql, nameOffset).line,
    });
  }

  // CREATE TABLE [IF NOT EXISTS] [schema.]table_name
  const ddlRegex =
    /CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)/gi;
  while ((match = ddlRegex.exec(sql)) !== null) {
    const name = match[1];
    const nameOffset = match.index + match[0].lastIndexOf(name);
    addSymbol({
      name,
      kind: "table_ddl",
      offset: nameOffset,
      line: offsetToLineCol(sql, nameOffset).line,
    });
  }

  // Table aliases: FROM|JOIN [schema.]table [AS] alias
  const aliasRegex =
    /\b(?:FROM|JOIN)\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/gi;
  while ((match = aliasRegex.exec(sql)) !== null) {
    const targetTable = match[1];
    const alias = match[2];
    if (SQL_KEYWORDS.has(alias.toUpperCase())) continue;
    const aliasOffset = match.index + match[0].lastIndexOf(alias);
    addSymbol({
      name: alias,
      kind: "alias",
      targetTable,
      offset: aliasOffset,
      line: offsetToLineCol(sql, aliasOffset).line,
    });
  }

  return symbols;
}

/** Find local declaration for the identifier at cursor offset. */
export function findDeclaration(
  sql: string,
  offset: number,
): { symbol: SqlSymbol; offset: number; line: number } | null {
  const token = wordAtOffset(sql, offset);
  if (!token) return null;
  const target = token.word.toLowerCase();
  const symbols = extractSqlSymbols(sql);
  const found = symbols.find((sym) => sym.name.toLowerCase() === target);
  if (!found) return null;
  return { symbol: found, offset: found.offset, line: found.line };
}

/** Real-time lexical & structural SQL error/warning detection. */
export function diagnoseSql(
  sql: string,
  knownTables: Set<string>,
): SqlDiagnostic[] {
  const diagnostics: SqlDiagnostic[] = [];
  const parenStack: number[] = [];

  let inSingle = false;
  let singleStart = 0;
  let inDouble = false;
  let doubleStart = 0;
  let inBlockComment = false;
  let blockStart = 0;

  let masked = "";
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        masked += "  ";
        i += 2;
        continue;
      }
      masked += ch === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }

    if (inSingle) {
      if (ch === "'" && next === "'") {
        masked += "  ";
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
      }
      masked += ch === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === '"' && next === '"') {
        masked += "  ";
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      masked += ch === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }

    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        masked += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      blockStart = i;
      masked += "  ";
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      singleStart = i;
      masked += " ";
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      doubleStart = i;
      masked += " ";
      i += 1;
      continue;
    }

    if (ch === "(") {
      parenStack.push(i);
    } else if (ch === ")") {
      if (parenStack.length === 0) {
        const pos = offsetToLineCol(sql, i);
        diagnostics.push({
          ...pos,
          offset: i,
          severity: "error",
          message: "Unmatched closing parenthesis ')'.",
        });
      } else {
        parenStack.pop();
      }
    }

    masked += ch;
    i += 1;
  }

  if (inSingle) {
    const pos = offsetToLineCol(sql, singleStart);
    diagnostics.push({
      ...pos,
      offset: singleStart,
      severity: "error",
      message: "Unclosed single-quoted string literal.",
    });
  }
  if (inDouble) {
    const pos = offsetToLineCol(sql, doubleStart);
    diagnostics.push({
      ...pos,
      offset: doubleStart,
      severity: "error",
      message: "Unclosed double-quoted identifier.",
    });
  }
  if (inBlockComment) {
    const pos = offsetToLineCol(sql, blockStart);
    diagnostics.push({
      ...pos,
      offset: blockStart,
      severity: "error",
      message: "Unclosed block comment '/*'.",
    });
  }
  for (const openIdx of parenStack) {
    const pos = offsetToLineCol(sql, openIdx);
    diagnostics.push({
      ...pos,
      offset: openIdx,
      severity: "error",
      message: "Unclosed opening parenthesis '('.",
    });
  }

  // Trailing comma before clause keywords or ')'
  const trailingCommaRegex = /,\s*(FROM|WHERE|GROUP|ORDER|SET|VALUES|\))/gi;
  let match: RegExpExecArray | null;
  while ((match = trailingCommaRegex.exec(masked)) !== null) {
    const pos = offsetToLineCol(sql, match.index);
    diagnostics.push({
      ...pos,
      offset: match.index,
      severity: "error",
      message: `Trailing comma before '${match[1]}'.`,
    });
  }

  // Warn on DELETE/UPDATE without WHERE per statement
  let stmtOffset = 0;
  for (const stmt of masked.split(";")) {
    const trimmed = stmt.trim();
    if (trimmed) {
      if (/^DELETE\s+FROM\b/i.test(trimmed) && !/\bWHERE\b/i.test(trimmed)) {
        const pos = offsetToLineCol(sql, stmtOffset);
        diagnostics.push({
          ...pos,
          offset: stmtOffset,
          severity: "warning",
          message: "DELETE without WHERE clause affects all rows.",
        });
      }
      if (/^UPDATE\b[\s\S]+\bSET\b/i.test(trimmed) && !/\bWHERE\b/i.test(trimmed)) {
        const pos = offsetToLineCol(sql, stmtOffset);
        diagnostics.push({
          ...pos,
          offset: stmtOffset,
          severity: "warning",
          message: "UPDATE without WHERE clause affects all rows.",
        });
      }
    }
    stmtOffset += stmt.length + 1;
  }

  // Unknown table references when metadata is loaded
  if (knownTables.size > 0) {
    const symbols = extractSqlSymbols(masked);
    const localNames = new Set(
      symbols
        .filter((s) => s.kind === "cte" || s.kind === "table_ddl")
        .map((s) => s.name.toLowerCase()),
    );
    const knownLower = new Set(
      Array.from(knownTables).map((t) => t.toLowerCase()),
    );

    const tableRefRegex =
      /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)\b/gi;
    while ((match = tableRefRegex.exec(masked)) !== null) {
      const tbl = match[1];
      const lower = tbl.toLowerCase();
      if (SQL_KEYWORDS.has(tbl.toUpperCase())) continue;
      if (knownLower.has(lower) || localNames.has(lower)) continue;
      const refOffset = match.index + match[0].lastIndexOf(tbl);
      const pos = offsetToLineCol(sql, refOffset);
      diagnostics.push({
        ...pos,
        offset: refOffset,
        severity: "warning",
        message: `Table '${tbl}' was not found in current database metadata.`,
      });
    }
  }

  return diagnostics;
}

/** Hover/cursor info for SQL keywords, aliases, CTEs, tables, and columns. */
export function getSymbolInfo(
  sql: string,
  offset: number,
  tables: Map<string, TableSchema>,
  tableNames: Set<string>,
): SymbolInfo | null {
  const token = wordAtOffset(sql, offset);
  if (!token) return null;

  const symbols = extractSqlSymbols(sql);
  const lower = token.word.toLowerCase();

  // Qualified column: alias.column or table.column
  if (token.qualifier) {
    const qualLower = token.qualifier.toLowerCase();
    const aliasSym = symbols.find(
      (s) => s.kind === "alias" && s.name.toLowerCase() === qualLower,
    );
    const tableKey = (aliasSym?.targetTable ?? token.qualifier).toLowerCase();
    const schema = tables.get(tableKey);
    if (schema) {
      const col = schema.columns.find((c) => c.name.toLowerCase() === lower);
      if (col) {
        const flags = [
          col.is_primary_key ? "PK" : null,
          col.nullable ? "NULL" : "NOT NULL",
          col.default ? `DEFAULT ${col.default}` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          title: `${schema.name}.${col.name}`,
          subtitle: col.raw_type || col.data_type,
          detail: flags || "Column",
        };
      }
    }
    return {
      title: `${token.qualifier}.${token.word}`,
      subtitle: "Column reference",
      detail: schema
        ? `Column not found in ${schema.name}`
        : `Loading metadata for ${tableKey}…`,
      tableToLoad: !schema && tableNames.has(tableKey) ? tableKey : undefined,
    };
  }

  // Local CTE or alias or CREATE TABLE
  const localSym = symbols.find((s) => s.name.toLowerCase() === lower);
  if (localSym) {
    if (localSym.kind === "alias" && localSym.targetTable) {
      const targetLower = localSym.targetTable.toLowerCase();
      const schema = tables.get(targetLower);
      return {
        title: localSym.name,
        subtitle: `Alias → ${localSym.targetTable} (line ${localSym.line})`,
        detail: schema
          ? `${schema.columns.length} cols: ${schema.columns
              .slice(0, 6)
              .map((c) => c.name)
              .join(", ")}${schema.columns.length > 6 ? "…" : ""}`
          : "Table alias",
        tableToLoad: !schema && tableNames.has(targetLower) ? targetLower : undefined,
      };
    }
    return {
      title: localSym.name,
      subtitle:
        localSym.kind === "cte"
          ? `CTE (line ${localSym.line})`
          : `CREATE TABLE (line ${localSym.line})`,
      detail: "Press F12 to jump to declaration",
    };
  }

  // Known database table
  if (tableNames.has(lower)) {
    const schema = tables.get(lower);
    if (schema) {
      return {
        title: schema.name,
        subtitle: `Table (${schema.columns.length} columns)`,
        detail: schema.columns
          .slice(0, 8)
          .map((c) => `${c.name}: ${c.raw_type}`)
          .join(", "),
      };
    }
    return {
      title: token.word,
      subtitle: "Database table",
      detail: "Fetching column schema…",
      tableToLoad: lower,
    };
  }

  // SQL Keyword documentation
  const doc = KEYWORD_DOCS[token.word.toUpperCase()];
  if (doc) {
    return {
      title: token.word.toUpperCase(),
      subtitle: "SQL Keyword",
      detail: doc,
    };
  }

  return null;
}

/** Rename all non-comment, non-string whole-word occurrences of the symbol at offset. */
export function renameSymbol(
  sql: string,
  offset: number,
  newName: string,
): { sql: string; count: number; oldName: string } | null {
  const token = wordAtOffset(sql, offset);
  const trimmedNew = newName.trim();
  if (!token || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedNew)) {
    return null;
  }

  const targetLower = token.word.toLowerCase();
  let result = "";
  let count = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Skip single-quoted strings
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      result += sql.slice(start, i);
      continue;
    }

    // Skip double-quoted identifiers
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') i += 2;
        else if (sql[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      result += sql.slice(start, i);
      continue;
    }

    // Skip line comments
    if (ch === "-" && next === "-") {
      const start = i;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      result += sql.slice(start, i);
      continue;
    }

    // Skip block comments
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(sql.length, i + 2);
      result += sql.slice(start, i);
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) i += 1;
      const ident = sql.slice(start, i);
      if (ident.toLowerCase() === targetLower) {
        result += trimmedNew;
        count += 1;
      } else {
        result += ident;
      }
      continue;
    }

    result += ch;
    i += 1;
  }

  return { sql: result, count, oldName: token.word };
}
