import type { ColumnDef } from "../types";
import { isValidName, suggestName, type NamingConvention } from "./namingRules";

export type NullableChange = "keep" | "nullable" | "not_null";
export type DefaultChange = "keep" | "set" | "drop";

export interface BulkFieldPatch {
  dataType?: string;
  nullable: NullableChange;
  defaultChange: DefaultChange;
  defaultValue?: string;
  applyNamingConvention?: NamingConvention | null;
}

export interface BulkEditPlan {
  statements: string[];
  warnings: string[];
}

function quoteIdent(driver: string, ident: string): string {
  if (driver === "mysql") return `\`${ident.replace(/`/g, "``")}\``;
  return `"${ident.replace(/"/g, '""')}"`;
}

function qualifiedTable(driver: string, schema: string, table: string): string {
  if (schema && driver !== "sqlite") {
    return `${quoteIdent(driver, schema)}.${quoteIdent(driver, table)}`;
  }
  return quoteIdent(driver, table);
}

/**
 * Build ALTER TABLE DDL statements (and engine compatibility warnings) for
 * applying a uniform patch across multiple selected columns.
 */
export function planBulkFieldEdit(params: {
  driver: string;
  schema: string;
  table: string;
  columns: ColumnDef[];
  selectedNames: string[];
  patch: BulkFieldPatch;
}): BulkEditPlan {
  const { driver, schema, table, columns, selectedNames, patch } = params;
  const statements: string[] = [];
  const warnings: string[] = [];

  const selectedSet = new Set(selectedNames);
  const targets = columns.filter((col) => selectedSet.has(col.name));
  if (targets.length === 0) {
    return { statements, warnings };
  }

  const targetTable = qualifiedTable(driver, schema, table);
  const nextType = patch.dataType?.trim() || "";
  const hasTypeChange = nextType.length > 0;
  const hasNullChange = patch.nullable !== "keep";
  const nextDefault = patch.defaultValue?.trim() ?? "";
  const hasDefaultChange =
    patch.defaultChange === "drop" ||
    (patch.defaultChange === "set" && nextDefault.length > 0);

  for (const col of targets) {
    let effectiveName = col.name;

    if (
      patch.applyNamingConvention &&
      !isValidName(col.name, patch.applyNamingConvention)
    ) {
      const candidate = suggestName(col.name, patch.applyNamingConvention);
      if (candidate && candidate !== col.name) {
        statements.push(
          `ALTER TABLE ${targetTable} RENAME COLUMN ${quoteIdent(driver, col.name)} TO ${quoteIdent(driver, candidate)}`,
        );
        effectiveName = candidate;
      }
    }

    if (!hasTypeChange && !hasNullChange && !hasDefaultChange) {
      continue;
    }

    const colIdent = quoteIdent(driver, effectiveName);

    if (driver === "postgres") {
      if (hasTypeChange) {
        statements.push(
          `ALTER TABLE ${targetTable} ALTER COLUMN ${colIdent} TYPE ${nextType}`,
        );
      }
      if (patch.nullable === "not_null") {
        statements.push(
          `ALTER TABLE ${targetTable} ALTER COLUMN ${colIdent} SET NOT NULL`,
        );
      } else if (patch.nullable === "nullable") {
        statements.push(
          `ALTER TABLE ${targetTable} ALTER COLUMN ${colIdent} DROP NOT NULL`,
        );
      }
      if (patch.defaultChange === "drop") {
        statements.push(
          `ALTER TABLE ${targetTable} ALTER COLUMN ${colIdent} DROP DEFAULT`,
        );
      } else if (patch.defaultChange === "set" && nextDefault.length > 0) {
        statements.push(
          `ALTER TABLE ${targetTable} ALTER COLUMN ${colIdent} SET DEFAULT ${nextDefault}`,
        );
      }
    } else if (driver === "mysql") {
      const resolvedType = hasTypeChange ? nextType : col.raw_type;
      const resolvedNull =
        patch.nullable === "not_null"
          ? "NOT NULL"
          : patch.nullable === "nullable"
            ? "NULL"
            : col.nullable
              ? "NULL"
              : "NOT NULL";

      let defaultClause = "";
      if (patch.defaultChange === "set" && nextDefault.length > 0) {
        defaultClause = ` DEFAULT ${nextDefault}`;
      } else if (patch.defaultChange === "keep" && col.default !== null) {
        defaultClause = ` DEFAULT ${col.default}`;
      }

      statements.push(
        `ALTER TABLE ${targetTable} MODIFY COLUMN ${colIdent} ${resolvedType} ${resolvedNull}${defaultClause}`,
      );
    } else {
      warnings.push(
        `SQLite does not support ALTER COLUMN for type/nullable/default on '${col.name}'; recreate the table or use Structure Sync.`,
      );
    }
  }

  return { statements, warnings };
}
