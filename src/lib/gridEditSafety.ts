import type { Cell, ColumnDef, QueryColumn, TableSchema } from "../types";

export interface ResolvedKey {
  kind: "pk" | "unique";
  columns: Array<{ def: ColumnDef; colIndex: number }>;
  indices: Set<number>;
  label: string;
  indexName?: string;
}

export type EditableQueryAnalysis =
  | {
      editable: true;
      schema: string;
      table: string;
      tableSchema: TableSchema;
      resolvedKey: ResolvedKey;
      readOnlyColumnIndices: Set<number>;
    }
  | {
      editable: false;
      reason: string;
      missingSchemaTarget?: { schema: string; table: string };
    };

export function quoteSqlIdent(name: string, driver: string): string {
  if (driver === "mysql") return `\`${name.replace(/`/g, "``")}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

export function qualifyTableName(
  driver: string,
  schema: string,
  table: string,
): string {
  if (schema && driver !== "sqlite") {
    return `${quoteSqlIdent(schema, driver)}.${quoteSqlIdent(table, driver)}`;
  }
  return quoteSqlIdent(table, driver);
}

export function formatOriginalKeyLiteral(
  cell: Cell | undefined,
  driver: string,
): string | null {
  if (!cell) return null;
  if (cell.kind === "null" || cell.kind === "bytes" || cell.truncated) {
    return null;
  }
  if (cell.kind === "int" || cell.kind === "float") {
    const trimmed = cell.text.trim();
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return trimmed;
    }
  }
  if (cell.kind === "bool") {
    const isTrue = cell.text.trim().toLowerCase() === "true" || cell.text.trim() === "1";
    if (driver === "postgres") return isTrue ? "TRUE" : "FALSE";
    return isTrue ? "1" : "0";
  }
  return `'${cell.text.replace(/'/g, "''")}'`;
}

export function formatEditLiteral(
  rawValue: string,
  colDef: ColumnDef | undefined,
  driver: string,
): string {
  const trimmed = rawValue.trim();
  if (trimmed.toUpperCase() === "NULL") return "NULL";

  const t = (colDef?.raw_type ?? colDef?.data_type ?? "").toLowerCase();
  const isNonTextType =
    t.includes("int") ||
    t.includes("float") ||
    t.includes("double") ||
    t.includes("real") ||
    t.includes("decimal") ||
    t.includes("numeric") ||
    t.includes("bool") ||
    t.includes("bit") ||
    t.includes("date") ||
    t.includes("time") ||
    t.includes("timestamp") ||
    t.includes("json") ||
    t.includes("uuid");

  if (rawValue === "" && colDef?.nullable && isNonTextType) {
    return "NULL";
  }

  if (
    (t.includes("int") ||
      t.includes("float") ||
      t.includes("double") ||
      t.includes("real") ||
      t.includes("decimal") ||
      t.includes("numeric")) &&
    trimmed !== "" &&
    /^-?\d+(\.\d+)?$/.test(trimmed)
  ) {
    return trimmed;
  }

  if (t.includes("bool") || t.includes("tinyint(1)")) {
    const lower = trimmed.toLowerCase();
    if (lower === "true" || trimmed === "1") {
      return driver === "postgres" ? "TRUE" : "1";
    }
    if (lower === "false" || trimmed === "0") {
      return driver === "postgres" ? "FALSE" : "0";
    }
  }

  return `'${rawValue.replace(/'/g, "''")}'`;
}

export function resolveDisplayedKey(
  tableSchema: TableSchema | null,
  displayedColumns: QueryColumn[],
  readOnlyColumnIndices?: Set<number>,
): ResolvedKey | null {
  if (!tableSchema || displayedColumns.length === 0) return null;

  const indicesByLowerName = new Map<string, number[]>();
  displayedColumns.forEach((col, index) => {
    const lower = col.name.toLowerCase();
    const list = indicesByLowerName.get(lower) ?? [];
    list.push(index);
    indicesByLowerName.set(lower, list);
  });

  const uniqueColIndex = (name: string): number | null => {
    const matches = indicesByLowerName.get(name.toLowerCase());
    if (!matches || matches.length !== 1) return null;
    const idx = matches[0];
    if (readOnlyColumnIndices?.has(idx)) return null;
    return idx;
  };

  const pkDefs = tableSchema.columns.filter((c) => c.is_primary_key);
  if (pkDefs.length > 0) {
    const resolved: Array<{ def: ColumnDef; colIndex: number }> = [];
    let valid = true;
    for (const pk of pkDefs) {
      const idx = uniqueColIndex(pk.name);
      if (idx === null) {
        valid = false;
        break;
      }
      resolved.push({ def: pk, colIndex: idx });
    }
    if (valid && resolved.length > 0) {
      return {
        kind: "pk",
        columns: resolved,
        indices: new Set(resolved.map((r) => r.colIndex)),
        label: `PK: ${resolved.map((r) => r.def.name).join(", ")}`,
      };
    }
  }

  const colDefByLower = new Map<string, ColumnDef>();
  for (const col of tableSchema.columns) {
    colDefByLower.set(col.name.toLowerCase(), col);
  }

  for (const idxDef of tableSchema.indexes) {
    if (!idxDef.unique || idxDef.columns.length === 0) continue;
    const resolved: Array<{ def: ColumnDef; colIndex: number }> = [];
    let valid = true;
    for (const colName of idxDef.columns) {
      const colDef = colDefByLower.get(colName.toLowerCase());
      const colIndex = uniqueColIndex(colName);
      if (!colDef || colIndex === null) {
        valid = false;
        break;
      }
      resolved.push({ def: colDef, colIndex });
    }
    if (valid && resolved.length > 0) {
      return {
        kind: "unique",
        columns: resolved,
        indices: new Set(resolved.map((r) => r.colIndex)),
        label: `KEY: ${resolved.map((r) => r.def.name).join(", ")}`,
        indexName: idxDef.name,
      };
    }
  }

  return null;
}

export function buildSafeRowUpdates(params: {
  driver: string;
  database: string;
  schema: string;
  table: string;
  tableSchema: TableSchema | null;
  displayedColumns: QueryColumn[];
  rows: Cell[][];
  changes: Array<{ rowIndex: number; cellIndex: number; newValue: string }>;
  readOnlyColumnIndices?: Set<number>;
  resolvedKey?: ResolvedKey | null;
}): {
  statements: string[];
  affectedRows: number;
  keyLabel: string;
  targetLabel: string;
  mutatedKeyColumns: string[];
  error?: string;
} {
  const {
    driver,
    schema,
    table,
    tableSchema,
    displayedColumns,
    rows,
    changes,
    readOnlyColumnIndices,
  } = params;

  const targetLabel = schema && driver !== "sqlite" ? `${schema}.${table}` : table;
  const resolvedKey =
    params.resolvedKey !== undefined
      ? params.resolvedKey
      : resolveDisplayedKey(tableSchema, displayedColumns, readOnlyColumnIndices);

  if (!tableSchema || !resolvedKey) {
    return {
      statements: [],
      affectedRows: 0,
      keyLabel: "",
      targetLabel,
      mutatedKeyColumns: [],
      error: "Cannot update rows: no displayed Primary Key or Unique Key.",
    };
  }

  if (changes.length === 0) {
    return {
      statements: [],
      affectedRows: 0,
      keyLabel: resolvedKey.label,
      targetLabel,
      mutatedKeyColumns: [],
    };
  }

  const colDefByLower = new Map<string, ColumnDef>();
  for (const col of tableSchema.columns) {
    colDefByLower.set(col.name.toLowerCase(), col);
  }

  const displayedCountByLower = new Map<string, number>();
  for (const col of displayedColumns) {
    const lower = col.name.toLowerCase();
    displayedCountByLower.set(lower, (displayedCountByLower.get(lower) ?? 0) + 1);
  }

  const changesByRow = new Map<number, Map<number, string>>();
  for (const change of changes) {
    let rowMap = changesByRow.get(change.rowIndex);
    if (!rowMap) {
      rowMap = new Map<number, string>();
      changesByRow.set(change.rowIndex, rowMap);
    }
    rowMap.set(change.cellIndex, change.newValue);
  }

  const qualified = qualifyTableName(driver, schema, table);
  const statements: string[] = [];
  const mutatedKeySet = new Set<string>();

  const sortedRowIndices = Array.from(changesByRow.keys()).sort((a, b) => a - b);
  for (const rowIndex of sortedRowIndices) {
    const origRow = rows[rowIndex];
    if (!origRow) {
      return {
        statements: [],
        affectedRows: 0,
        keyLabel: resolvedKey.label,
        targetLabel,
        mutatedKeyColumns: [],
        error: `Cannot update row #${rowIndex + 1}: row data not found.`,
      };
    }

    const whereParts: string[] = [];
    for (const keyCol of resolvedKey.columns) {
      const keyCell = origRow[keyCol.colIndex];
      const literal = formatOriginalKeyLiteral(keyCell, driver);
      if (literal === null) {
        return {
          statements: [],
          affectedRows: 0,
          keyLabel: resolvedKey.label,
          targetLabel,
          mutatedKeyColumns: [],
          error: `Cannot safely update row #${rowIndex + 1}: key column '${keyCol.def.name}' is NULL, binary, or truncated.`,
        };
      }
      whereParts.push(`${quoteSqlIdent(keyCol.def.name, driver)} = ${literal}`);
    }

    const rowEdits = changesByRow.get(rowIndex)!;
    const setParts: string[] = [];
    const sortedCellIndices = Array.from(rowEdits.keys()).sort((a, b) => a - b);

    for (const cellIndex of sortedCellIndices) {
      if (readOnlyColumnIndices?.has(cellIndex)) {
        const name = displayedColumns[cellIndex]?.name ?? `#${cellIndex + 1}`;
        return {
          statements: [],
          affectedRows: 0,
          keyLabel: resolvedKey.label,
          targetLabel,
          mutatedKeyColumns: [],
          error: `Column '${name}' is read-only and cannot be updated.`,
        };
      }

      const dispCol = displayedColumns[cellIndex];
      if (!dispCol) {
        return {
          statements: [],
          affectedRows: 0,
          keyLabel: resolvedKey.label,
          targetLabel,
          mutatedKeyColumns: [],
          error: `Invalid column index ${cellIndex} on row #${rowIndex + 1}.`,
        };
      }

      const lowerName = dispCol.name.toLowerCase();
      if ((displayedCountByLower.get(lowerName) ?? 0) !== 1) {
        return {
          statements: [],
          affectedRows: 0,
          keyLabel: resolvedKey.label,
          targetLabel,
          mutatedKeyColumns: [],
          error: `Column '${dispCol.name}' appears multiple times in result and cannot be safely updated.`,
        };
      }

      const colDef = colDefByLower.get(lowerName);
      if (!colDef) {
        return {
          statements: [],
          affectedRows: 0,
          keyLabel: resolvedKey.label,
          targetLabel,
          mutatedKeyColumns: [],
          error: `Column '${dispCol.name}' does not belong to table '${targetLabel}'.`,
        };
      }

      if (resolvedKey.indices.has(cellIndex)) {
        mutatedKeySet.add(colDef.name);
      }

      const rawVal = rowEdits.get(cellIndex)!;
      setParts.push(
        `${quoteSqlIdent(colDef.name, driver)} = ${formatEditLiteral(rawVal, colDef, driver)}`,
      );
    }

    if (setParts.length > 0) {
      statements.push(
        `UPDATE ${qualified} SET ${setParts.join(", ")} WHERE ${whereParts.join(" AND ")}`,
      );
    }
  }

  return {
    statements,
    affectedRows: statements.length,
    keyLabel: resolvedKey.label,
    targetLabel,
    mutatedKeyColumns: Array.from(mutatedKeySet),
  };
}

export function buildSafeRowDeletes(params: {
  driver: string;
  database: string;
  schema: string;
  table: string;
  tableSchema: TableSchema | null;
  displayedColumns: QueryColumn[];
  rows: Cell[][];
  rowIndices: number[];
  resolvedKey?: ResolvedKey | null;
}): {
  statements: string[];
  keyLabel: string;
  targetLabel: string;
  error?: string;
} {
  const { driver, schema, table, tableSchema, displayedColumns, rows, rowIndices } = params;
  const targetLabel = schema && driver !== "sqlite" ? `${schema}.${table}` : table;
  const resolvedKey =
    params.resolvedKey !== undefined
      ? params.resolvedKey
      : resolveDisplayedKey(tableSchema, displayedColumns);

  if (!tableSchema || !resolvedKey) {
    return {
      statements: [],
      keyLabel: "",
      targetLabel,
      error: "Cannot delete rows: no displayed Primary Key or Unique Key.",
    };
  }

  const qualified = qualifyTableName(driver, schema, table);
  const statements: string[] = [];

  for (const rowIndex of [...rowIndices].sort((a, b) => a - b)) {
    const origRow = rows[rowIndex];
    if (!origRow) continue;
    const whereParts: string[] = [];
    for (const keyCol of resolvedKey.columns) {
      const keyCell = origRow[keyCol.colIndex];
      const literal = formatOriginalKeyLiteral(keyCell, driver);
      if (literal === null) {
        return {
          statements: [],
          keyLabel: resolvedKey.label,
          targetLabel,
          error: `Cannot safely delete row #${rowIndex + 1}: key column '${keyCol.def.name}' is NULL, binary, or truncated.`,
        };
      }
      whereParts.push(`${quoteSqlIdent(keyCol.def.name, driver)} = ${literal}`);
    }
    statements.push(`DELETE FROM ${qualified} WHERE ${whereParts.join(" AND ")}`);
  }

  return {
    statements,
    keyLabel: resolvedKey.label,
    targetLabel,
  };
}

interface SqlToken {
  text: string;
  upper: string;
  kind: "word" | "symbol";
  depth: number;
}

function tokenizeTopLevelSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  let depth = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment --
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }

    // Hash comment # (MySQL)
    if (ch === "#") {
      i++;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      const start = i;
      i++;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          if (sql[i] === "'") {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      const raw = sql.slice(start, i);
      tokens.push({ text: raw, upper: raw.toUpperCase(), kind: "symbol", depth });
      continue;
    }

    // Quoted identifiers: `...`, "...", [...]
    if (ch === "`" || ch === '"' || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      const start = i;
      i++;
      while (i < len) {
        if (sql[i] === close) {
          i++;
          if (close !== "]" && sql[i] === close) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      const raw = sql.slice(start, i);
      tokens.push({ text: raw, upper: raw.toUpperCase(), kind: "word", depth });
      continue;
    }

    if (ch === "(") {
      tokens.push({ text: "(", upper: "(", kind: "symbol", depth });
      depth++;
      i++;
      continue;
    }

    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      tokens.push({ text: ")", upper: ")", kind: "symbol", depth });
      i++;
      continue;
    }

    if (ch === "," || ch === "." || ch === ";" || ch === "*") {
      tokens.push({ text: ch, upper: ch, kind: "symbol", depth });
      i++;
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      const word = sql.slice(start, i);
      tokens.push({ text: word, upper: word.toUpperCase(), kind: "word", depth });
      continue;
    }

    // Other operators/symbols
    tokens.push({ text: ch, upper: ch, kind: "symbol", depth });
    i++;
  }

  // Strip trailing semicolons
  while (tokens.length > 0 && tokens[tokens.length - 1].text === ";") {
    tokens.pop();
  }
  return tokens;
}

function unquoteIdent(token: string): string {
  if (token.length >= 2) {
    if (token.startsWith("`") && token.endsWith("`")) {
      return token.slice(1, -1).replace(/``/g, "`");
    }
    if (token.startsWith('"') && token.endsWith('"')) {
      return token.slice(1, -1).replace(/""/g, '"');
    }
    if (token.startsWith("[") && token.endsWith("]")) {
      return token.slice(1, -1);
    }
  }
  return token;
}

const AGGREGATE_FN_RE = /^(COUNT|SUM|AVG|MIN|MAX|GROUP_CONCAT|STRING_AGG|ARRAY_AGG|JSON_AGG|JSONB_AGG)$/i;
const FORBIDDEN_TOP_KEYWORDS = new Set([
  "WITH",
  "DISTINCT",
  "GROUP",
  "HAVING",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "INTO",
  "VALUES",
]);

const POST_FROM_KEYWORDS = new Set(["WHERE", "ORDER", "LIMIT", "OFFSET", "FETCH"]);

export function analyzeEditableQueryResult(params: {
  sql: string;
  displayedColumns: QueryColumn[];
  dbObjects: Array<{ schema: string; name: string; kind: string }>;
  schemaCache: Map<string, TableSchema>;
  driver: string;
  currentDatabase: string;
}): EditableQueryAnalysis {
  const { sql, displayedColumns, dbObjects, schemaCache, driver, currentDatabase } = params;

  if (displayedColumns.length === 0) {
    return { editable: false, reason: "Read-only: no columns returned." };
  }

  const tokens = tokenizeTopLevelSql(sql);
  if (tokens.length === 0 || tokens[0].upper !== "SELECT") {
    return { editable: false, reason: "Read-only: only single-table SELECT queries are editable." };
  }

  for (const tok of tokens) {
    if (tok.depth === 0 && FORBIDDEN_TOP_KEYWORDS.has(tok.upper)) {
      return {
        editable: false,
        reason: `Read-only: queries containing ${tok.upper} cannot be edited directly.`,
      };
    }
  }

  const fromIdx = tokens.findIndex((t) => t.depth === 0 && t.upper === "FROM");
  if (fromIdx < 0 || fromIdx + 1 >= tokens.length) {
    return { editable: false, reason: "Read-only: query has no FROM table." };
  }

  // Check if SELECT list contains aggregate or window functions
  const selectTokens = tokens.slice(1, fromIdx);
  for (let i = 0; i < selectTokens.length; i++) {
    const t = selectTokens[i];
    if (t.upper === "OVER" && selectTokens[i + 1]?.text === "(") {
      return { editable: false, reason: "Read-only: window function results cannot be edited." };
    }
    if (AGGREGATE_FN_RE.test(t.text) && selectTokens[i + 1]?.text === "(") {
      return { editable: false, reason: "Read-only: aggregate query results cannot be edited." };
    }
  }

  // Parse FROM target
  let cursor = fromIdx + 1;
  if (tokens[cursor].text === "(") {
    return { editable: false, reason: "Read-only: subquery in FROM is not editable." };
  }

  const identParts: string[] = [];
  if (tokens[cursor].kind !== "word") {
    return { editable: false, reason: "Read-only: unrecognized FROM target." };
  }
  identParts.push(unquoteIdent(tokens[cursor].text));
  cursor++;

  while (
    cursor + 1 < tokens.length &&
    tokens[cursor].text === "." &&
    tokens[cursor + 1].kind === "word"
  ) {
    identParts.push(unquoteIdent(tokens[cursor + 1].text));
    cursor += 2;
  }

  if (identParts.length > 3) {
    return { editable: false, reason: "Read-only: invalid table reference." };
  }

  // Optional table alias: [AS] alias
  if (cursor < tokens.length && tokens[cursor].depth === 0) {
    if (tokens[cursor].upper === "AS") {
      cursor++;
      if (cursor < tokens.length && tokens[cursor].kind === "word") {
        cursor++;
      }
    } else if (
      tokens[cursor].kind === "word" &&
      !POST_FROM_KEYWORDS.has(tokens[cursor].upper) &&
      !FORBIDDEN_TOP_KEYWORDS.has(tokens[cursor].upper)
    ) {
      cursor++;
    }
  }

  // Ensure nothing unsafe follows the single FROM table (e.g., comma join)
  if (cursor < tokens.length) {
    const nextTok = tokens[cursor];
    if (nextTok.text === ",") {
      return { editable: false, reason: "Read-only: multi-table comma joins cannot be edited." };
    }
    if (nextTok.depth === 0 && !POST_FROM_KEYWORDS.has(nextTok.upper)) {
      return {
        editable: false,
        reason: `Read-only: unsupported clause '${nextTok.text}' after FROM table.`,
      };
    }
  }

  // Resolve table against dbObjects
  let qualifier1 = "";
  let qualifier2 = "";
  let rawTableName = "";
  if (identParts.length === 1) {
    rawTableName = identParts[0];
  } else if (identParts.length === 2) {
    qualifier1 = identParts[0];
    rawTableName = identParts[1];
  } else {
    qualifier2 = identParts[0];
    qualifier1 = identParts[1];
    rawTableName = identParts[2];
  }

  const lowerTable = rawTableName.toLowerCase();
  const matchingObjects = dbObjects.filter(
    (obj) => obj.name.toLowerCase() === lowerTable,
  );

  if (matchingObjects.length === 0) {
    return {
      editable: false,
      reason: `Read-only: table '${rawTableName}' not found in current database.`,
    };
  }

  // Reject views explicitly
  const nonTable = matchingObjects.find(
    (obj) => obj.kind !== "table" && (!qualifier1 || obj.schema.toLowerCase() === qualifier1.toLowerCase()),
  );
  const matchingTables = matchingObjects.filter((obj) => obj.kind === "table");
  if (matchingTables.length === 0 && nonTable) {
    return { editable: false, reason: "Read-only: views cannot be edited directly." };
  }

  let matchedTable: { schema: string; name: string; kind: string } | undefined;

  if (qualifier1) {
    if (driver === "sqlite") {
      if (qualifier1.toLowerCase() !== "main") {
        return { editable: false, reason: "Read-only: attached database tables cannot be edited." };
      }
      matchedTable = matchingTables[0];
    } else if (driver === "mysql") {
      if (qualifier1.toLowerCase() !== currentDatabase.toLowerCase()) {
        return { editable: false, reason: "Read-only: cross-database queries cannot be edited." };
      }
      matchedTable = matchingTables[0];
    } else {
      // Postgres
      if (qualifier2 && qualifier2.toLowerCase() !== currentDatabase.toLowerCase()) {
        return { editable: false, reason: "Read-only: cross-database queries cannot be edited." };
      }
      matchedTable = matchingTables.find(
        (obj) => obj.schema.toLowerCase() === qualifier1.toLowerCase(),
      );
      if (!matchedTable) {
        return {
          editable: false,
          reason: `Read-only: table '${qualifier1}.${rawTableName}' not found.`,
        };
      }
    }
  } else {
    if (matchingTables.length === 1) {
      matchedTable = matchingTables[0];
    } else {
      const preferred = matchingTables.find((obj) =>
        driver === "postgres"
          ? obj.schema.toLowerCase() === "public"
          : obj.schema.toLowerCase() === currentDatabase.toLowerCase(),
      );
      if (!preferred) {
        return {
          editable: false,
          reason: `Read-only: ambiguous table '${rawTableName}' across multiple schemas.`,
        };
      }
      matchedTable = preferred;
    }
  }

  if (!matchedTable) {
    return { editable: false, reason: "Read-only: target table could not be resolved." };
  }

  const qualKey = `${matchedTable.schema.toLowerCase()}.${matchedTable.name.toLowerCase()}`;
  let tableSchema = schemaCache.get(qualKey);
  if (!tableSchema) {
    const fallback = schemaCache.get(matchedTable.name.toLowerCase());
    if (
      fallback &&
      (!matchedTable.schema ||
        fallback.schema.toLowerCase() === matchedTable.schema.toLowerCase())
    ) {
      tableSchema = fallback;
    }
  }

  if (!tableSchema) {
    return {
      editable: false,
      reason: "Loading table key metadata...",
      missingSchemaTarget: { schema: matchedTable.schema, table: matchedTable.name },
    };
  }

  // Determine read-only columns from SELECT projection
  const selectItems: SqlToken[][] = [];
  let currentItem: SqlToken[] = [];
  for (const tok of selectTokens) {
    if (tok.depth === 0 && tok.text === ",") {
      selectItems.push(currentItem);
      currentItem = [];
    } else {
      currentItem.push(tok);
    }
  }
  if (currentItem.length > 0) selectItems.push(currentItem);

  const schemaColSet = new Set(tableSchema.columns.map((c) => c.name.toLowerCase()));
  const displayedCounts = new Map<string, number>();
  for (const col of displayedColumns) {
    const lower = col.name.toLowerCase();
    displayedCounts.set(lower, (displayedCounts.get(lower) ?? 0) + 1);
  }

  const readOnlyColumnIndices = new Set<number>();
  const hasStar = selectItems.some(
    (item) =>
      item.length === 1 && item[0].text === "*" ||
      (item.length >= 2 && item[item.length - 1].text === "*" && item[item.length - 2].text === "."),
  );

  if (hasStar || selectItems.length !== displayedColumns.length) {
    displayedColumns.forEach((col, idx) => {
      const lower = col.name.toLowerCase();
      if (!schemaColSet.has(lower) || (displayedCounts.get(lower) ?? 0) !== 1) {
        readOnlyColumnIndices.add(idx);
      }
    });
  } else {
    selectItems.forEach((item, idx) => {
      // Plain column reference: col | alias.col | schema.table.col, optionally AS sameName
      let expr = item;
      let aliasName: string | null = null;

      const asPos = item.findIndex((t) => t.depth === 0 && t.upper === "AS");
      if (asPos >= 0) {
        if (asPos === item.length - 2 && item[item.length - 1].kind === "word") {
          aliasName = unquoteIdent(item[item.length - 1].text);
          expr = item.slice(0, asPos);
        } else {
          readOnlyColumnIndices.add(idx);
          return;
        }
      }

      // Check expr is only words separated by '.'
      let validRef = expr.length > 0 && expr.length % 2 === 1;
      for (let i = 0; i < expr.length && validRef; i++) {
        if (i % 2 === 0 && expr[i].kind !== "word") validRef = false;
        if (i % 2 === 1 && expr[i].text !== ".") validRef = false;
      }

      if (!validRef) {
        readOnlyColumnIndices.add(idx);
        return;
      }

      const colName = unquoteIdent(expr[expr.length - 1].text);
      const lowerCol = colName.toLowerCase();
      const dispLower = displayedColumns[idx].name.toLowerCase();

      if (
        !schemaColSet.has(lowerCol) ||
        (aliasName !== null && aliasName.toLowerCase() !== lowerCol) ||
        dispLower !== lowerCol ||
        (displayedCounts.get(dispLower) ?? 0) !== 1
      ) {
        readOnlyColumnIndices.add(idx);
      }
    });
  }

  const resolvedKey = resolveDisplayedKey(
    tableSchema,
    displayedColumns,
    readOnlyColumnIndices,
  );

  if (!resolvedKey) {
    const pkCols = tableSchema.columns.filter((c) => c.is_primary_key).map((c) => c.name);
    if (pkCols.length > 0) {
      return {
        editable: false,
        reason: `Read-only: include PK column(s) (${pkCols.join(", ")}) in SELECT to enable safe editing.`,
      };
    }
    return {
      editable: false,
      reason: `Read-only: table '${matchedTable.name}' has no Primary Key or Unique Key.`,
    };
  }

  return {
    editable: true,
    schema: matchedTable.schema,
    table: matchedTable.name,
    tableSchema,
    resolvedKey,
    readOnlyColumnIndices,
  };
}

export function parseClipboardTsv(raw: string): string[][] {
  if (raw === "") return [];

  // Strip a single trailing CRLF or LF (Excel copies always end with one)
  let text = raw;
  if (text.endsWith("\r\n")) {
    text = text.slice(0, -2);
  } else if (text.endsWith("\n") || text.endsWith("\r")) {
    text = text.slice(0, -1);
  }

  if (text === "") return [[""]];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }

    if (ch === '"' && field === "") {
      inQuotes = true;
      i++;
      continue;
    }

    if (ch === "\t") {
      row.push(field);
      field = "";
      i++;
      continue;
    }

    if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 2;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
      continue;
    }

    field += ch;
    i++;
  }

  row.push(field);
  rows.push(row);
  return rows;
}

export function formatSelectionToTsv(
  rows: Cell[][],
  edits: Map<string, string>,
  range: { minRow: number; maxRow: number; minCol: number; maxCol: number },
): string {
  const outRows: string[] = [];
  for (let r = range.minRow; r <= range.maxRow; r++) {
    const row = rows[r];
    if (!row) continue;
    const outCols: string[] = [];
    for (let c = range.minCol; c <= range.maxCol; c++) {
      const editVal = edits.get(`${r}-${c}`);
      let val: string;
      if (editVal !== undefined) {
        val = editVal;
      } else {
        const cell = row[c];
        val = !cell || cell.kind === "null" ? "" : cell.text;
      }
      if (/[\t\n\r"]/.test(val)) {
        outCols.push(`"${val.replace(/"/g, '""')}"`);
      } else {
        outCols.push(val);
      }
    }
    outRows.push(outCols.join("\t"));
  }
  return outRows.join("\n");
}
