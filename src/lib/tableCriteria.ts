import type { ColumnDef } from "../types";
import { quoteIdent } from "./objectDdl";

export type FilterOperator =
  | "="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "LIKE"
  | "NOT LIKE"
  | "CONTAINS"
  | "STARTS WITH"
  | "ENDS WITH"
  | "IN"
  | "NOT IN"
  | "IS NULL"
  | "IS NOT NULL"
  | "BETWEEN";

export const FILTER_OPERATORS: FilterOperator[] = [
  "=",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "CONTAINS",
  "STARTS WITH",
  "ENDS WITH",
  "LIKE",
  "NOT LIKE",
  "IN",
  "NOT IN",
  "BETWEEN",
  "IS NULL",
  "IS NOT NULL",
];

export interface FilterRule {
  id: string;
  enabled: boolean;
  column: string;
  operator: FilterOperator;
  value: string;
  value2?: string;
  connector: "AND" | "OR";
  grouped?: boolean;
}

export interface SortRule {
  id: string;
  enabled: boolean;
  column: string;
  direction: "ASC" | "DESC";
}

export interface GroupRule {
  id: string;
  enabled: boolean;
  column: string;
}

function isNumericColumn(col?: ColumnDef): boolean {
  const t = (col?.raw_type ?? col?.data_type ?? "").toLowerCase();
  return (
    t.includes("int") ||
    t.includes("float") ||
    t.includes("double") ||
    t.includes("real") ||
    t.includes("decimal") ||
    t.includes("numeric")
  );
}

function formatSqlLiteral(raw: string, col?: ColumnDef): string {
  const trimmed = raw.trim();
  if (trimmed.toUpperCase() === "NULL") return "NULL";
  if (isNumericColumn(col) && trimmed !== "" && Number.isFinite(Number(trimmed))) {
    return trimmed;
  }
  return `'${raw.replace(/'/g, "''")}'`;
}

function escapeLike(raw: string): string {
  return raw.replace(/'/g, "''");
}

export function buildWhereClause(
  rules: FilterRule[],
  driver: string,
  columns: ColumnDef[],
): string {
  const active = rules.filter((r) => r.enabled && r.column.trim());
  if (active.length === 0) return "";

  const colMap = new Map(columns.map((c) => [c.name, c]));
  const parts: string[] = [];

  for (let i = 0; i < active.length; i += 1) {
    const rule = active[i];
    const colDef = colMap.get(rule.column);
    const colIdent = quoteIdent(driver, rule.column);
    let expr = "";

    switch (rule.operator) {
      case "IS NULL":
        expr = `${colIdent} IS NULL`;
        break;
      case "IS NOT NULL":
        expr = `${colIdent} IS NOT NULL`;
        break;
      case "CONTAINS":
        expr = `${colIdent} LIKE '%${escapeLike(rule.value)}%'`;
        break;
      case "STARTS WITH":
        expr = `${colIdent} LIKE '${escapeLike(rule.value)}%'`;
        break;
      case "ENDS WITH":
        expr = `${colIdent} LIKE '%${escapeLike(rule.value)}'`;
        break;
      case "IN":
      case "NOT IN": {
        const items = rule.value
          .split(",")
          .map((v) => v.trim())
          .filter((v) => v.length > 0)
          .map((v) => formatSqlLiteral(v, colDef));
        expr =
          items.length > 0
            ? `${colIdent} ${rule.operator} (${items.join(", ")})`
            : `${colIdent} ${rule.operator} ('')`;
        break;
      }
      case "BETWEEN": {
        const v1 = formatSqlLiteral(rule.value, colDef);
        const v2 = formatSqlLiteral(rule.value2 ?? "", colDef);
        expr = `${colIdent} BETWEEN ${v1} AND ${v2}`;
        break;
      }
      default:
        expr = `${colIdent} ${rule.operator} ${formatSqlLiteral(rule.value, colDef)}`;
        break;
    }

    if (rule.grouped) {
      expr = `(${expr})`;
    }
    if (i === 0) {
      parts.push(expr);
    } else {
      parts.push(`${active[i - 1].connector} ${expr}`);
    }
  }

  return parts.join(" ");
}

export function buildOrderByClause(rules: SortRule[], driver: string): string {
  return rules
    .filter((r) => r.enabled && r.column.trim())
    .map((r) => `${quoteIdent(driver, r.column)} ${r.direction}`)
    .join(", ");
}

export function buildGroupByClause(rules: GroupRule[], driver: string): string {
  return rules
    .filter((r) => r.enabled && r.column.trim())
    .map((r) => quoteIdent(driver, r.column))
    .join(", ");
}

export interface SavedTableCriteria {
  mode: "builder" | "text";
  filterRules: FilterRule[];
  sortRules: SortRule[];
  groupRules: GroupRule[];
  textFilter: string;
  textSort: string;
  textGroup: string;
  appliedFilter: string;
  appliedOrderClause: string;
  appliedGroupBy: string;
}

const CRITERIA_STORAGE_KEY = "navicow.tableCriteria";
const MAX_SAVED_CRITERIA = 200;

export function tableCriteriaKey(
  profileId: string,
  database: string,
  schema: string,
  table: string,
): string {
  return `${profileId}|${database}|${schema}|${table}`;
}

function readAllCriteria(): Record<string, SavedTableCriteria> {
  try {
    const raw = window.localStorage.getItem(CRITERIA_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, SavedTableCriteria>) : {};
  } catch {
    return {};
  }
}

function writeAllCriteria(map: Record<string, SavedTableCriteria>) {
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX_SAVED_CRITERIA) {
      const trimmed: Record<string, SavedTableCriteria> = {};
      for (const k of keys.slice(keys.length - MAX_SAVED_CRITERIA)) {
        trimmed[k] = map[k];
      }
      window.localStorage.setItem(CRITERIA_STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    window.localStorage.setItem(CRITERIA_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export function loadSavedTableCriteria(key: string): SavedTableCriteria | null {
  const all = readAllCriteria();
  return all[key] ?? null;
}

export function saveTableCriteria(key: string, criteria: SavedTableCriteria): void {
  const all = readAllCriteria();
  all[key] = criteria;
  writeAllCriteria(all);
}

export function clearSavedTableCriteria(key: string): void {
  const all = readAllCriteria();
  if (key in all) {
    delete all[key];
    writeAllCriteria(all);
  }
}
