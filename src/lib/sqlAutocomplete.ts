import type { Driver, TableSchema } from "../types";
import {
  COMMON_FUNCTIONS,
  COMMON_KEYWORDS,
  DRIVER_FUNCTIONS,
  DRIVER_KEYWORDS,
  SQL_TYPES,
} from "./sqlHighlight";
import { extractSqlSymbols } from "./sqlInsight";

export type CompletionKind =
  | "table"
  | "view"
  | "column"
  | "database"
  | "alias"
  | "cte"
  | "function"
  | "keyword"
  | "type"
  | "snippet";

export interface CompletionItem {
  label: string;
  insertText: string;
  kind: CompletionKind;
  detail?: string;
  score: number;
}

export interface CompletionResult {
  replaceStart: number;
  replaceEnd: number;
  items: CompletionItem[];
}

function getSnippets(driver: Driver): Array<{ label: string; insertText: string; detail: string }> {
  const base = [
    { label: "SELECT * FROM ...", insertText: "SELECT * FROM ", detail: "Query snippet" },
    { label: "INSERT INTO ...", insertText: "INSERT INTO  () VALUES ();", detail: "Insert snippet" },
    { label: "UPDATE ... SET ...", insertText: "UPDATE  SET  WHERE ;", detail: "Update snippet" },
    { label: "DELETE FROM ...", insertText: "DELETE FROM  WHERE ;", detail: "Delete snippet" },
    {
      label: "CREATE TABLE ...",
      insertText: "CREATE TABLE  (\n  id INTEGER PRIMARY KEY\n);",
      detail: "DDL snippet",
    },
    { label: "WITH cte AS (...)", insertText: "WITH cte AS (\n  SELECT \n)\nSELECT * FROM cte;", detail: "CTE snippet" },
  ];
  if (driver === "sqlite") {
    base.push({ label: "PRAGMA table_info(...)", insertText: "PRAGMA table_info();", detail: "SQLite pragma" });
  } else if (driver === "mysql") {
    base.push(
      { label: "SHOW TABLES;", insertText: "SHOW TABLES;", detail: "MySQL metadata" },
      { label: "SHOW CREATE TABLE ...", insertText: "SHOW CREATE TABLE ;", detail: "MySQL DDL" },
    );
  } else if (driver === "postgres") {
    base.push({ label: "EXPLAIN ANALYZE ...", insertText: "EXPLAIN ANALYZE ", detail: "Postgres plan" });
  }
  return base;
}

function extractReferencedTables(sql: string): Set<string> {
  const refs = new Set<string>();
  const regex = /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?([`"\w]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(sql)) !== null) {
    const clean = m[1].replace(/^[`"]|[`"]$/g, "").toLowerCase();
    if (clean) refs.add(clean);
  }
  return refs;
}

function lastSignificantTokenBefore(text: string): string {
  const stripped = text
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trimEnd();
  if (!stripped) return "";
  const lastChar = stripped[stripped.length - 1];
  if (lastChar === "," || lastChar === "=" || lastChar === "(" || lastChar === ";") {
    return lastChar;
  }
  const m = stripped.match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/);
  return m ? m[1].toUpperCase() : "";
}

function matchBonus(label: string, prefixLower: string): number {
  if (!prefixLower) return 0;
  const lower = label.toLowerCase();
  if (lower === prefixLower) return 260;
  if (lower.startsWith(prefixLower)) return 200;
  if (lower.includes(prefixLower)) return 80;
  return -1;
}

export function getSqlCompletions(params: {
  sql: string;
  cursorOffset: number;
  driver: Driver;
  databases: string[];
  schemas: string[];
  objects: Array<{ schema: string; name: string; kind: string }>;
  schemaCache: Map<string, TableSchema>;
  force?: boolean;
}): CompletionResult | null {
  const {
    sql,
    cursorOffset,
    driver,
    databases,
    schemas,
    objects,
    schemaCache,
    force = false,
  } = params;

  const before = sql.slice(0, cursorOffset);
  const wordMatch = before.match(/([A-Za-z0-9_$]*)$/);
  const prefix = wordMatch ? wordMatch[1] : "";
  const replaceStart = cursorOffset - prefix.length;
  const replaceEnd = cursorOffset;
  const prefixLower = prefix.toLowerCase();

  // Detect `<qualifier>.<prefix>`
  const beforeWord = before.slice(0, replaceStart);
  const dotMatch = beforeWord.match(/([`"]?[A-Za-z_][A-Za-z0-9_$]*[`"]?)\s*\.$/);
  const qualifierRaw = dotMatch ? dotMatch[1].replace(/^[`"]|[`"]$/g, "") : null;

  if (!force && !qualifierRaw && prefix.length === 0) {
    return null;
  }

  const symbols = extractSqlSymbols(sql);
  const candidates: CompletionItem[] = [];

  const pushCandidate = (item: Omit<CompletionItem, "score">, baseScore: number) => {
    const bonus = matchBonus(item.label, prefixLower);
    if (bonus < 0) return;
    candidates.push({ ...item, score: baseScore + bonus });
  };

  if (qualifierRaw) {
    const qualLower = qualifierRaw.toLowerCase();
    const aliasSym = symbols.find(
      (s) => s.kind === "alias" && s.name.toLowerCase() === qualLower,
    );
    const resolvedTable = (aliasSym?.targetTable ?? qualifierRaw).toLowerCase();
    const tblSchema = schemaCache.get(resolvedTable);

    if (tblSchema) {
      for (const col of tblSchema.columns) {
        pushCandidate(
          {
            label: col.name,
            insertText: col.name,
            kind: "column",
            detail: `${tblSchema.name} · ${col.raw_type}${col.is_primary_key ? " · PK" : ""}`,
          },
          1000,
        );
      }
    }

    // Also match schema/database qualifier (e.g. main.customers)
    const matchingObjs = objects.filter(
      (obj) =>
        obj.schema.toLowerCase() === qualLower ||
        databases.some((d) => d.toLowerCase() === qualLower),
    );
    for (const obj of matchingObjs) {
      pushCandidate(
        {
          label: obj.name,
          insertText: obj.name,
          kind: obj.kind === "view" ? "view" : "table",
          detail: obj.schema || qualifierRaw,
        },
        900,
      );
    }
  } else {
    const prevTok = lastSignificantTokenBefore(beforeWord);
    const referencedTables = extractReferencedTables(sql);

    const isTableCtx = new Set([
      "FROM",
      "JOIN",
      "INTO",
      "UPDATE",
      "TABLE",
      "TRUNCATE",
      "DESCRIBE",
      "DESC",
    ]).has(prevTok);
    const isDbCtx = new Set(["USE", "DATABASE", "SCHEMA"]).has(prevTok);
    const isColumnCtx = new Set([
      "SELECT",
      "WHERE",
      "ON",
      "AND",
      "OR",
      "SET",
      "BY",
      "HAVING",
      ",",
      "=",
      "(",
    ]).has(prevTok);

    const tableScore = isTableCtx ? 950 : isColumnCtx ? 620 : 760;
    const dbScore = isDbCtx ? 960 : isTableCtx ? 760 : 540;
    const refColScore = isColumnCtx ? 960 : isTableCtx ? 480 : 780;
    const allColScore = isColumnCtx ? 740 : 520;
    const fnScore = isColumnCtx ? 680 : 500;
    const kwScore = isTableCtx ? 440 : 560;

    for (const obj of objects) {
      pushCandidate(
        {
          label: obj.name,
          insertText: obj.name,
          kind: obj.kind === "view" ? "view" : "table",
          detail: obj.schema ? `${obj.schema} (${obj.kind})` : obj.kind,
        },
        tableScore,
      );
    }

    for (const sym of symbols) {
      pushCandidate(
        {
          label: sym.name,
          insertText: sym.name,
          kind: sym.kind === "cte" ? "cte" : "alias",
          detail:
            sym.kind === "alias" && sym.targetTable
              ? `Alias → ${sym.targetTable}`
              : "CTE",
        },
        isTableCtx && sym.kind === "cte" ? 900 : 860,
      );
    }

    for (const [tblLower, tblSchema] of schemaCache.entries()) {
      const isReferenced = referencedTables.has(tblLower);
      for (const col of tblSchema.columns) {
        pushCandidate(
          {
            label: col.name,
            insertText: col.name,
            kind: "column",
            detail: `${tblSchema.name}.${col.name} (${col.raw_type})`,
          },
          isReferenced ? refColScore : allColScore,
        );
      }
    }

    for (const db of databases) {
      if (!db) continue;
      pushCandidate(
        { label: db, insertText: db, kind: "database", detail: "Database" },
        dbScore,
      );
    }
    for (const sc of schemas) {
      if (!sc) continue;
      pushCandidate(
        { label: sc, insertText: sc, kind: "database", detail: "Schema" },
        dbScore - 10,
      );
    }

    for (const fn of COMMON_FUNCTIONS) {
      pushCandidate(
        { label: fn, insertText: `${fn}()`, kind: "function", detail: "SQL Function" },
        fnScore,
      );
    }
    for (const fn of DRIVER_FUNCTIONS[driver]) {
      pushCandidate(
        {
          label: fn,
          insertText: `${fn}()`,
          kind: "function",
          detail: `${driver.toUpperCase()} Function`,
        },
        fnScore + 15,
      );
    }

    for (const t of SQL_TYPES) {
      pushCandidate(
        { label: t, insertText: t, kind: "type", detail: "Data Type" },
        prevTok === "(" || prevTok === "AS" ? 840 : 420,
      );
    }

    for (const kw of COMMON_KEYWORDS) {
      pushCandidate(
        { label: kw, insertText: kw, kind: "keyword", detail: "Keyword" },
        kwScore,
      );
    }
    for (const kw of DRIVER_KEYWORDS[driver]) {
      pushCandidate(
        {
          label: kw,
          insertText: kw,
          kind: "keyword",
          detail: `${driver.toUpperCase()} Keyword`,
        },
        kwScore + 15,
      );
    }

    if (prevTok === "" || prevTok === ";") {
      for (const sn of getSnippets(driver)) {
        pushCandidate(
          {
            label: sn.label,
            insertText: sn.insertText,
            kind: "snippet",
            detail: sn.detail,
          },
          700,
        );
      }
    }
  }

  // Deduplicate by (kind, label.toLowerCase()), keeping highest score.
  const dedup = new Map<string, CompletionItem>();
  for (const item of candidates) {
    const key = `${item.kind}:${item.label.toLowerCase()}`;
    const existing = dedup.get(key);
    if (!existing || item.score > existing.score) {
      dedup.set(key, item);
    }
  }

  const items = Array.from(dedup.values())
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .slice(0, 30);

  if (items.length === 0) return null;
  return { replaceStart, replaceEnd, items };
}
