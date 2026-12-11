import type { TableSchema } from "../types";
import { suggestName, type NamingConvention } from "./namingRules";

export type ModelViewMode = "hybrid" | "physical" | "logical";
export type ModelDialect = "postgres" | "mysql" | "sqlite";
export type Cardinality = "1:N" | "1:1" | "N:M";

export interface ModelColumn {
  id: string;
  physicalName: string;
  logicalName: string;
  physicalType: string;
  domainType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  defaultValue?: string;
  comment?: string;
}

export interface ModelTable {
  id: string;
  physicalName: string;
  logicalName: string;
  description?: string;
  x: number;
  y: number;
  columns: ModelColumn[];
}

export interface ModelRelation {
  id: string;
  name: string;
  fromTableId: string;
  fromColumn: string;
  toTableId: string;
  toColumn: string;
  cardinality: Cardinality;
}

export interface SchemaModel {
  name: string;
  dialect: ModelDialect;
  tables: ModelTable[];
  relations: ModelRelation[];
}

let modelIdSeq = 0;
export function nextModelId(prefix: string): string {
  modelIdSeq += 1;
  return `${prefix}-${modelIdSeq}-${Date.now().toString(36)}`;
}

/** Convert snake_case / camelCase / kebab-case identifier to Title Case logical name. */
export function humanizeName(physical: string): string {
  const words = physical
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_\-\s]+/)
    .filter(Boolean);
  if (words.length === 0) return physical;
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

/** Map a physical SQL data type into a logical domain type. */
export function inferDomainType(rawType: string, isPk = false): string {
  const upper = rawType.toUpperCase();
  if (isPk && (upper.includes("INT") || upper.includes("UUID"))) {
    return "Identifier";
  }
  if (upper.includes("BOOL") || upper === "BIT" || upper === "TINYINT(1)") {
    return "Flag";
  }
  if (
    upper.includes("DECIMAL") ||
    upper.includes("NUMERIC") ||
    upper.includes("MONEY")
  ) {
    return "Money";
  }
  if (
    upper.includes("INT") ||
    upper.includes("REAL") ||
    upper.includes("FLOAT") ||
    upper.includes("DOUBLE")
  ) {
    return "Number";
  }
  if (
    upper.includes("TIMESTAMP") ||
    upper.includes("DATETIME") ||
    upper.includes("DATE") ||
    upper.includes("TIME")
  ) {
    return "Timestamp";
  }
  if (upper.includes("JSON")) {
    return "Json";
  }
  if (
    upper.includes("CHAR") ||
    upper.includes("TEXT") ||
    upper.includes("CLOB") ||
    upper.includes("VARCHAR")
  ) {
    return "Text";
  }
  if (upper.includes("UUID")) {
    return "Identifier";
  }
  return "Custom";
}

/** Arrange tables on a clean 3-column grid. */
export function autoLayoutTables(tables: ModelTable[]): ModelTable[] {
  const colsPerRow = 3;
  const startX = 48;
  const startY = 48;
  const stepX = 290;
  const stepY = 240;

  return tables.map((table, index) => ({
    ...table,
    x: startX + (index % colsPerRow) * stepX,
    y: startY + Math.floor(index / colsPerRow) * stepY,
  }));
}

/** Reverse-engineer a list of TableSchema objects into a hybrid SchemaModel. */
export function modelFromTableSchemas(
  schemas: TableSchema[],
  dialect: ModelDialect,
  name: string,
): SchemaModel {
  const tables: ModelTable[] = schemas.map((schema) => ({
    id: nextModelId("tbl"),
    physicalName: schema.name,
    logicalName: humanizeName(schema.name),
    x: 48,
    y: 48,
    columns: schema.columns.map((col) => ({
      id: nextModelId("col"),
      physicalName: col.name,
      logicalName: humanizeName(col.name),
      physicalType: col.raw_type || col.data_type || "TEXT",
      domainType: inferDomainType(
        col.raw_type || col.data_type || "",
        col.is_primary_key,
      ),
      nullable: col.nullable,
      isPrimaryKey: col.is_primary_key,
      defaultValue: col.default ?? undefined,
      comment: col.comment ?? undefined,
    })),
  }));

  const byLowerName = new Map<string, ModelTable>();
  for (const tbl of tables) {
    byLowerName.set(tbl.physicalName.toLowerCase(), tbl);
  }

  const relations: ModelRelation[] = [];
  for (const tbl of tables) {
    for (const col of tbl.columns) {
      const lower = col.physicalName.toLowerCase();
      if (!lower.endsWith("_id") || lower.length <= 3) continue;
      const prefix = lower.slice(0, -3);
      const target =
        byLowerName.get(prefix) ??
        byLowerName.get(`${prefix}s`) ??
        byLowerName.get(`${prefix}es`);
      if (!target || target.id === tbl.id) continue;
      const targetCol =
        target.columns.find((c) => c.isPrimaryKey) ??
        target.columns.find((c) => c.physicalName.toLowerCase() === "id");
      if (!targetCol) continue;

      relations.push({
        id: nextModelId("rel"),
        name: `fk_${tbl.physicalName}_${col.physicalName}`,
        fromTableId: tbl.id,
        fromColumn: col.physicalName,
        toTableId: target.id,
        toColumn: targetCol.physicalName,
        cardinality: "1:N",
      });
    }
  }

  return {
    name,
    dialect,
    tables: autoLayoutTables(tables),
    relations,
  };
}

/** Sync logical names to physical names using the active centralized naming convention. */
export function syncLogicalToPhysical(
  model: SchemaModel,
  convention: NamingConvention,
): SchemaModel {
  const renameColMap = new Map<string, Map<string, string>>();

  const tables = model.tables.map((tbl) => {
    const colRenames = new Map<string, string>();
    const nextTablePhysical = suggestName(tbl.logicalName || tbl.physicalName, convention);
    const columns = tbl.columns.map((col) => {
      const nextColPhysical = suggestName(
        col.logicalName || col.physicalName,
        convention,
      );
      if (nextColPhysical && nextColPhysical !== col.physicalName) {
        colRenames.set(col.physicalName, nextColPhysical);
      }
      return {
        ...col,
        physicalName: nextColPhysical || col.physicalName,
      };
    });
    renameColMap.set(tbl.id, colRenames);
    return {
      ...tbl,
      physicalName: nextTablePhysical || tbl.physicalName,
      columns,
    };
  });

  const relations = model.relations.map((rel) => {
    const fromRenames = renameColMap.get(rel.fromTableId);
    const toRenames = renameColMap.get(rel.toTableId);
    return {
      ...rel,
      fromColumn: fromRenames?.get(rel.fromColumn) ?? rel.fromColumn,
      toColumn: toRenames?.get(rel.toColumn) ?? rel.toColumn,
    };
  });

  return { ...model, tables, relations };
}

function quoteIdent(dialect: ModelDialect, ident: string): string {
  if (dialect === "mysql") return `\`${ident.replace(/`/g, "``")}\``;
  return `"${ident.replace(/"/g, '""')}"`;
}

/** Generate CREATE TABLE DDL statements for all tables and relations in the model. */
export function generateModelDdl(model: SchemaModel): string {
  const tableById = new Map(model.tables.map((t) => [t.id, t]));
  const chunks: string[] = [];

  for (const tbl of model.tables) {
    const lines: string[] = [];
    const pkCols = tbl.columns.filter((c) => c.isPrimaryKey).map((c) => c.physicalName);

    for (const col of tbl.columns) {
      const parts = [quoteIdent(model.dialect, col.physicalName), col.physicalType || "TEXT"];
      if (!col.nullable) parts.push("NOT NULL");
      if (col.defaultValue !== undefined && col.defaultValue.trim() !== "") {
        parts.push(`DEFAULT ${col.defaultValue.trim()}`);
      }
      lines.push(`  ${parts.join(" ")}`);
    }

    if (pkCols.length > 0) {
      lines.push(
        `  PRIMARY KEY (${pkCols.map((c) => quoteIdent(model.dialect, c)).join(", ")})`,
      );
    }

    for (const rel of model.relations) {
      if (rel.fromTableId !== tbl.id) continue;
      const target = tableById.get(rel.toTableId);
      if (!target) continue;
      const constraintName = rel.name
        ? `CONSTRAINT ${quoteIdent(model.dialect, rel.name)} `
        : "";
      lines.push(
        `  ${constraintName}FOREIGN KEY (${quoteIdent(model.dialect, rel.fromColumn)}) REFERENCES ${quoteIdent(model.dialect, target.physicalName)} (${quoteIdent(model.dialect, rel.toColumn)})`,
      );
    }

    chunks.push(
      `CREATE TABLE ${quoteIdent(model.dialect, tbl.physicalName)} (\n${lines.join(",\n")}\n);`,
    );
  }

  return chunks.join("\n\n");
}

/** Default sample model shown when opening the ER Modeler without a DB connection. */
export function createSampleModel(): SchemaModel {
  const usersId = nextModelId("tbl");
  const ordersId = nextModelId("tbl");

  return {
    name: "Sample Commerce Model",
    dialect: "postgres",
    tables: [
      {
        id: usersId,
        physicalName: "users",
        logicalName: "Users",
        description: "Registered customer accounts",
        x: 60,
        y: 60,
        columns: [
          {
            id: nextModelId("col"),
            physicalName: "id",
            logicalName: "User ID",
            physicalType: "BIGINT",
            domainType: "Identifier",
            nullable: false,
            isPrimaryKey: true,
          },
          {
            id: nextModelId("col"),
            physicalName: "email",
            logicalName: "Email Address",
            physicalType: "VARCHAR(255)",
            domainType: "Text",
            nullable: false,
            isPrimaryKey: false,
          },
          {
            id: nextModelId("col"),
            physicalName: "created_at",
            logicalName: "Created At",
            physicalType: "TIMESTAMP",
            domainType: "Timestamp",
            nullable: false,
            isPrimaryKey: false,
          },
        ],
      },
      {
        id: ordersId,
        physicalName: "orders",
        logicalName: "Orders",
        description: "Customer purchase orders",
        x: 380,
        y: 60,
        columns: [
          {
            id: nextModelId("col"),
            physicalName: "id",
            logicalName: "Order ID",
            physicalType: "BIGINT",
            domainType: "Identifier",
            nullable: false,
            isPrimaryKey: true,
          },
          {
            id: nextModelId("col"),
            physicalName: "user_id",
            logicalName: "Customer",
            physicalType: "BIGINT",
            domainType: "Identifier",
            nullable: false,
            isPrimaryKey: false,
          },
          {
            id: nextModelId("col"),
            physicalName: "total_amount",
            logicalName: "Total Amount",
            physicalType: "DECIMAL(12,2)",
            domainType: "Money",
            nullable: false,
            isPrimaryKey: false,
            defaultValue: "0",
          },
          {
            id: nextModelId("col"),
            physicalName: "status",
            logicalName: "Order Status",
            physicalType: "VARCHAR(32)",
            domainType: "Text",
            nullable: false,
            isPrimaryKey: false,
            defaultValue: "'pending'",
          },
        ],
      },
    ],
    relations: [
      {
        id: nextModelId("rel"),
        name: "fk_orders_user_id",
        fromTableId: ordersId,
        fromColumn: "user_id",
        toTableId: usersId,
        toColumn: "id",
        cardinality: "1:N",
      },
    ],
  };
}
