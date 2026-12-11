import {
  autoLayoutTables,
  humanizeName,
  inferDomainType,
  nextModelId,
  type ModelColumn,
  type ModelDialect,
  type ModelRelation,
  type ModelTable,
} from "./modelSchema";

interface PendingFk {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  name?: string;
}

function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        while (i < sql.length && sql[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
          i += 1;
        }
        i += 2;
        continue;
      }
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }
    out += ch;
    i += 1;
  }

  return out;
}

function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractTableName(raw: string): string {
  const parts = raw.split(".");
  return unquoteIdent(parts[parts.length - 1] ?? raw);
}

/** Split comma-separated items at parentheses depth 0 outside quotes. */
function splitTopLevelCommas(body: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let start = 0;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "'" && !inDouble && !inBacktick) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
    } else if (ch === "`" && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
    } else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") depth += 1;
      else if (ch === ")" && depth > 0) depth -= 1;
      else if (ch === "," && depth === 0) {
        const piece = body.slice(start, i).trim();
        if (piece) items.push(piece);
        start = i + 1;
      }
    }
  }

  const tail = body.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

/** Find matching closing ')' starting at openIdx. */
function findMatchingParen(sql: string, openIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = openIdx; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'" && !inDouble && !inBacktick) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
    } else if (ch === "`" && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
    } else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function readDataType(rest: string): { dataType: string; remainder: string } {
  const match = rest.match(/^([A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)?)/);
  if (!match) return { dataType: "TEXT", remainder: rest };

  const base = match[1];
  const upperBase = base.toUpperCase();
  // Avoid swallowing constraints like NOT NULL / PRIMARY KEY as part of type name.
  const twoWordTypes = new Set([
    "DOUBLE PRECISION",
    "CHARACTER VARYING",
    "TIMESTAMP WITH",
    "TIMESTAMP WITHOUT",
  ]);
  const baseWord = upperBase.includes(" ")
    ? twoWordTypes.has(upperBase)
      ? base
      : base.split(/\s+/)[0]
    : base;

  let after = rest.slice(baseWord.length).trimStart();
  let fullType = baseWord;

  if (after.startsWith("(")) {
    const close = findMatchingParen(after, 0);
    if (close !== -1) {
      fullType += after.slice(0, close + 1);
      after = after.slice(close + 1).trimStart();
    }
  }

  return { dataType: fullType, remainder: after };
}

/** Parse CREATE TABLE and ALTER TABLE FOREIGN KEY DDL into ModelTable/ModelRelation objects. */
export function parseSqlToModel(
  sql: string,
  _dialect: ModelDialect = "postgres",
): { tables: ModelTable[]; relations: ModelRelation[]; warnings: string[] } {
  const cleaned = stripSqlComments(sql);
  const tables: ModelTable[] = [];
  const pendingFks: PendingFk[] = [];
  const warnings: string[] = [];

  const createRegex =
    /CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"[\]\w.]+)\s*\(/gi;

  let match: RegExpExecArray | null;
  while ((match = createRegex.exec(cleaned)) !== null) {
    const tableName = extractTableName(match[1]);
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingParen(cleaned, openIdx);
    if (closeIdx === -1) {
      warnings.push(`Unclosed CREATE TABLE body for '${tableName}'.`);
      continue;
    }

    const body = cleaned.slice(openIdx + 1, closeIdx);
    const items = splitTopLevelCommas(body);
    const columns: ModelColumn[] = [];
    const tablePkCols = new Set<string>();

    for (const item of items) {
      const upper = item.toUpperCase();

      // Table-level PRIMARY KEY (...)
      const pkMatch = item.match(
        /^(?:CONSTRAINT\s+[`"\[\]\w]+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i,
      );
      if (pkMatch) {
        for (const rawCol of pkMatch[1].split(",")) {
          tablePkCols.add(unquoteIdent(rawCol).toLowerCase());
        }
        continue;
      }

      // Table-level FOREIGN KEY (...) REFERENCES ...
      const fkMatch = item.match(
        /^(?:CONSTRAINT\s+([`"\[\]\w]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([`"\[\]\w.]+)\s*\(([^)]+)\)/i,
      );
      if (fkMatch) {
        pendingFks.push({
          name: fkMatch[1] ? unquoteIdent(fkMatch[1]) : undefined,
          fromTable: tableName,
          fromColumn: unquoteIdent(fkMatch[2].split(",")[0]),
          toTable: extractTableName(fkMatch[3]),
          toColumn: unquoteIdent(fkMatch[4].split(",")[0]),
        });
        continue;
      }

      if (
        /^(?:CONSTRAINT\s+[`"\[\]\w]+\s+)?(?:UNIQUE|CHECK|EXCLUDE)\b/i.test(item) ||
        /^(?:INDEX|KEY|FULLTEXT|SPATIAL)\b/i.test(upper)
      ) {
        continue;
      }

      // Column definition: <ident> <type> [constraints...]
      const colIdentMatch = item.match(/^(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/);
      if (!colIdentMatch) continue;

      const colName = unquoteIdent(colIdentMatch[1]);
      const { dataType, remainder } = readDataType(colIdentMatch[2]);
      const remUpper = remainder.toUpperCase();
      const isPk = /\bPRIMARY\s+KEY\b/.test(remUpper);
      const isNotNull = isPk || /\bNOT\s+NULL\b/.test(remUpper);

      const defaultMatch = remainder.match(
        /\bDEFAULT\s+((?:'[^']*')|(?:"[^"]*")|(?:[^\s,]+(?:\([^)]*\))?))/i,
      );
      const defaultValue = defaultMatch ? defaultMatch[1] : undefined;

      const inlineRefMatch = remainder.match(
        /\bREFERENCES\s+([`"\[\]\w.]+)\s*\(([^)]+)\)/i,
      );
      if (inlineRefMatch) {
        pendingFks.push({
          fromTable: tableName,
          fromColumn: colName,
          toTable: extractTableName(inlineRefMatch[1]),
          toColumn: unquoteIdent(inlineRefMatch[2].split(",")[0]),
        });
      }

      columns.push({
        id: nextModelId("col"),
        physicalName: colName,
        logicalName: humanizeName(colName),
        physicalType: dataType,
        domainType: inferDomainType(dataType, isPk),
        nullable: !isNotNull,
        isPrimaryKey: isPk,
        defaultValue,
      });
    }

    for (const col of columns) {
      if (tablePkCols.has(col.physicalName.toLowerCase())) {
        col.isPrimaryKey = true;
        col.nullable = false;
        col.domainType = inferDomainType(col.physicalType, true);
      }
    }

    tables.push({
      id: nextModelId("tbl"),
      physicalName: tableName,
      logicalName: humanizeName(tableName),
      x: 48,
      y: 48,
      columns,
    });
  }

  // Parse ALTER TABLE ... ADD [CONSTRAINT ...] FOREIGN KEY ...
  const alterFkRegex =
    /ALTER\s+TABLE\s+([`"\[\]\w.]+)\s+ADD\s+(?:CONSTRAINT\s+([`"\[\]\w]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([`"\[\]\w.]+)\s*\(([^)]+)\)/gi;
  let alterMatch: RegExpExecArray | null;
  while ((alterMatch = alterFkRegex.exec(cleaned)) !== null) {
    pendingFks.push({
      fromTable: extractTableName(alterMatch[1]),
      name: alterMatch[2] ? unquoteIdent(alterMatch[2]) : undefined,
      fromColumn: unquoteIdent(alterMatch[3].split(",")[0]),
      toTable: extractTableName(alterMatch[4]),
      toColumn: unquoteIdent(alterMatch[5].split(",")[0]),
    });
  }

  const byLowerName = new Map(tables.map((t) => [t.physicalName.toLowerCase(), t]));
  const relations: ModelRelation[] = [];

  for (const fk of pendingFks) {
    const fromTbl = byLowerName.get(fk.fromTable.toLowerCase());
    const toTbl = byLowerName.get(fk.toTable.toLowerCase());
    if (!fromTbl || !toTbl) {
      warnings.push(
        `Skipped foreign key ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn} (table not found in script).`,
      );
      continue;
    }
    relations.push({
      id: nextModelId("rel"),
      name: fk.name ?? `fk_${fromTbl.physicalName}_${fk.fromColumn}`,
      fromTableId: fromTbl.id,
      fromColumn: fk.fromColumn,
      toTableId: toTbl.id,
      toColumn: fk.toColumn,
      cardinality: "1:N",
    });
  }

  return {
    tables: autoLayoutTables(tables),
    relations,
    warnings,
  };
}
