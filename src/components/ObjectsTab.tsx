import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api";
import type { ConnectionInfo, DbObject, ExportFormat, ObjectKind } from "../types";
import {
  dropObjectSql,
  duplicateTableSql,
  emptyTableSql,
  quoteIdent,
  quoteQualified,
  truncateTableSql,
} from "../lib/objectDdl";
import {
  IconEdit,
  IconExport,
  IconImport,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTable,
  IconTerminal,
  IconTrash,
  IconView,
} from "./Icons";
import { ConfirmDialog, ContextMenu, type ContextMenuItem, Modal, Notice } from "./ui";

export type ObjectCategory =
  | "all"
  | "table"
  | "view"
  | "function"
  | "procedure"
  | "trigger"
  | "sequence";

type Notify = (kind: "success" | "error" | "info", message: string) => void;

interface ObjectsTabProps {
  session: ConnectionInfo;
  database: string;
  schema: string;
  initialCategory?: ObjectCategory;
  refreshToken?: number;
  onOpenTable: (table: string, designMode?: boolean) => void;
  onOpenQuery: (objectName?: string) => void;
  onNewTable?: () => void;
  onImport: (table?: string) => void;
  onExport: (
    table: string,
    opts?: { format?: ExportFormat; structureOnly?: boolean },
  ) => void;
  onReverseToModel: () => void;
  onChangeDatabase?: (nextDatabase: string, nextSchema: string) => void;
  onObjectsChanged?: () => void;
  notify: Notify;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

function matchesCategory(kind: ObjectKind, cat: ObjectCategory): boolean {
  if (cat === "all") return true;
  if (cat === "table") return kind === "table";
  if (cat === "view") return kind === "view" || kind === "materialized_view";
  if (cat === "function") return kind === "function";
  if (cat === "procedure") return kind === "procedure";
  if (cat === "trigger") return kind === "trigger";
  if (cat === "sequence") return kind === "sequence";
  return true;
}

function categoryLabel(cat: ObjectCategory, count: number): string {
  const noun =
    cat === "all"
      ? "object"
      : cat === "table"
        ? "table"
        : cat === "view"
          ? "view"
          : cat === "function"
            ? "function"
            : cat === "procedure"
              ? "procedure"
              : cat === "trigger"
                ? "trigger"
                : "sequence";
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function ObjectsTab({
  session,
  database,
  schema,
  initialCategory = "table",
  refreshToken = 0,
  onOpenTable,
  onOpenQuery,
  onNewTable,
  onImport,
  onExport,
  onReverseToModel,
  onChangeDatabase,
  onObjectsChanged,
  notify,
}: ObjectsTabProps) {
  const [objects, setObjects] = useState<DbObject[]>([]);
  const [dbList, setDbList] = useState<string[]>(() => session.databases);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [category, setCategory] = useState<ObjectCategory>(initialCategory);
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [search, setSearch] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    obj: DbObject;
  } | null>(null);

  const [ddlBusy, setDdlBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newTableName, setNewTableName] = useState("");
  const [newCols, setNewCols] = useState<
    Array<{ name: string; type: string; pk: boolean; nullable: boolean }>
  >([
    { name: "id", type: "INTEGER", pk: true, nullable: false },
    { name: "name", type: "TEXT", pk: false, nullable: false },
  ]);
  const [renameTarget, setRenameTarget] = useState<DbObject | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [duplicateTarget, setDuplicateTarget] = useState<{
    obj: DbObject;
    withData: boolean;
  } | null>(null);
  const [duplicateName, setDuplicateName] = useState("");
  const [confirmTarget, setConfirmTarget] = useState<{
    title: string;
    message: string;
    statements: string[];
    confirmLabel: string;
    successMessage: string;
  } | null>(null);

  useEffect(() => {
    setCategory(initialCategory);
  }, [initialCategory]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      let effectiveDb = database;
      let availableDbs = session.databases;
      if (availableDbs.length === 0) {
        availableDbs = await api.listDatabases(session.session_id).catch(() => []);
      }
      if (availableDbs.length > 0) {
        setDbList(availableDbs);
      }
      if (!effectiveDb) {
        effectiveDb =
          availableDbs.find(
            (d) =>
              ![
                "information_schema",
                "mysql",
                "performance_schema",
                "sys",
                "template0",
                "template1",
              ].includes(d.toLowerCase()),
          ) ??
          availableDbs[0] ??
          "";
        if (effectiveDb && onChangeDatabase) {
          const nextSchema =
            session.driver === "sqlite"
              ? "main"
              : session.driver === "mysql"
                ? effectiveDb
                : "public";
          onChangeDatabase(effectiveDb, nextSchema);
        }
      }
      if (!effectiveDb) {
        setObjects([]);
        return;
      }
      let effectiveSchema = schema;
      if (session.driver === "sqlite") {
        effectiveSchema = "main";
      } else if (session.driver === "mysql") {
        effectiveSchema = effectiveDb;
      } else if (!effectiveSchema) {
        const schemas = await api
          .listSchemas(session.session_id, effectiveDb)
          .catch((): string[] => []);
        effectiveSchema = schemas.includes("public") ? "public" : schemas[0] ?? "";
      }
      const list = await api.listObjects(
        session.session_id,
        effectiveDb,
        effectiveSchema,
      );
      setObjects(list);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, [session.session_id, session.driver, session.databases, database, schema, onChangeDatabase]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return objects.filter((obj) => {
      if (!matchesCategory(obj.kind, category)) return false;
      if (q && !obj.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [objects, category, search]);

  const selectedObj = useMemo(
    () => filtered.find((obj) => obj.name === selectedName) ?? null,
    [filtered, selectedName],
  );

  function openCreateTableModal() {
    setNewTableName("");
    setNewCols([
      { name: "id", type: "INTEGER", pk: true, nullable: false },
      { name: "name", type: "TEXT", pk: false, nullable: false },
    ]);
    setCreateOpen(true);
  }

  function buildCreateTableDdl(): string {
    const tblName = newTableName.trim() || "new_table";
    const defs = newCols
      .filter((c) => c.name.trim())
      .map((c) => {
        const parts = [
          quoteIdent(session.driver, c.name.trim()),
          c.type.trim() || "TEXT",
        ];
        if (!c.nullable || c.pk) parts.push("NOT NULL");
        return `  ${parts.join(" ")}`;
      });
    const pks = newCols
      .filter((c) => c.pk && c.name.trim())
      .map((c) => quoteIdent(session.driver, c.name.trim()));
    if (pks.length > 0) {
      defs.push(`  PRIMARY KEY (${pks.join(", ")})`);
    }
    return `CREATE TABLE ${quoteQualified(session.driver, schema, tblName)} (\n${defs.join(",\n")}\n)`;
  }

  async function submitCreateTable() {
    if (!newTableName.trim()) {
      notify("error", "Table name is required.");
      return;
    }
    if (newCols.every((c) => !c.name.trim())) {
      notify("error", "At least one column is required.");
      return;
    }
    setDdlBusy(true);
    try {
      await api.executeSql(session.session_id, database, buildCreateTableDdl(), 1);
      await load();
      onObjectsChanged?.();
      notify("success", `Table '${newTableName.trim()}' created.`);
      setCreateOpen(false);
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setDdlBusy(false);
    }
  }

  async function runStatements(statements: string[], successMessage: string) {
    setDdlBusy(true);
    try {
      await api.applyStructurePlan(session.session_id, database, statements);
      await load();
      onObjectsChanged?.();
      notify("success", successMessage);
      setConfirmTarget(null);
      setRenameTarget(null);
      setDuplicateTarget(null);
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setDdlBusy(false);
    }
  }

  function openObject(obj: DbObject, designMode = false) {
    if (obj.kind === "table" || obj.kind === "view" || obj.kind === "materialized_view") {
      onOpenTable(obj.name, designMode);
    } else {
      onOpenQuery(obj.name);
    }
  }

  function buildContextItems(obj: DbObject): ContextMenuItem[] {
    const isTable = obj.kind === "table";
    const canOpen =
      isTable || obj.kind === "view" || obj.kind === "materialized_view";
    const items: ContextMenuItem[] = [
      {
        label: isTable ? "Open Table" : canOpen ? "Open View" : "Open in Query",
        onClick: () => openObject(obj, false),
      },
      {
        label: "Design Table",
        disabled: !isTable,
        onClick: () => onOpenTable(obj.name, true),
      },
      {
        label: "New Table",
        onClick: () => (onNewTable ? onNewTable() : openCreateTableModal()),
      },
      { separator: true },
      {
        label: "Rename",
        disabled: !isTable,
        onClick: () => {
          setRenameTarget(obj);
          setRenameValue(obj.name);
        },
      },
      {
        label: "Empty Table",
        disabled: !isTable,
        danger: true,
        onClick: () =>
          setConfirmTarget({
            title: `Empty Table: ${obj.name}`,
            message: `Delete all rows from '${obj.name}'? The table structure will be preserved.`,
            statements: [emptyTableSql(session.driver, schema, obj.name)],
            confirmLabel: "Empty Table",
            successMessage: `Emptied table '${obj.name}'.`,
          }),
      },
      {
        label: "Truncate Table",
        disabled: !isTable,
        danger: true,
        onClick: () =>
          setConfirmTarget({
            title: `Truncate Table: ${obj.name}`,
            message: `Truncate '${obj.name}' and remove all rows immediately?`,
            statements: [truncateTableSql(session.driver, schema, obj.name)],
            confirmLabel: "Truncate Table",
            successMessage: `Truncated table '${obj.name}'.`,
          }),
      },
      {
        label: "Duplicate Table (Structure Only)",
        disabled: !isTable,
        onClick: () => {
          setDuplicateTarget({ obj, withData: false });
          setDuplicateName(`${obj.name}_copy`);
        },
      },
      {
        label: "Duplicate Table (Structure & Data)",
        disabled: !isTable,
        onClick: () => {
          setDuplicateTarget({ obj, withData: true });
          setDuplicateName(`${obj.name}_copy`);
        },
      },
      {
        label: `Delete ${obj.kind === "table" ? "Table" : "Object"}`,
        danger: true,
        onClick: () =>
          setConfirmTarget({
            title: `Drop ${obj.kind}: ${obj.name}`,
            message: `Permanently drop '${obj.name}' from '${database}'? This cannot be undone.`,
            statements: [dropObjectSql(session.driver, schema, obj)],
            confirmLabel: "Drop",
            successMessage: `Dropped '${obj.name}'.`,
          }),
      },
      { separator: true },
      {
        label: "Import Wizard...",
        onClick: () => onImport(isTable ? obj.name : undefined),
      },
      {
        label: "Export Wizard...",
        disabled: !canOpen,
        onClick: () => onExport(obj.name),
      },
      {
        label: "Dump SQL File (Structure & Data)...",
        disabled: !canOpen,
        onClick: () => onExport(obj.name, { format: "sql", structureOnly: false }),
      },
      {
        label: "Dump SQL File (Structure Only)...",
        disabled: !canOpen,
        onClick: () => onExport(obj.name, { format: "sql", structureOnly: true }),
      },
      { separator: true },
      {
        label: "Reverse Tables to Model...",
        onClick: onReverseToModel,
      },
      {
        label: "Refresh",
        onClick: () => void load(),
      },
    ];
    return items;
  }

  function renderIcon(kind: ObjectKind) {
    if (kind === "view" || kind === "materialized_view") {
      return <IconView size={14} />;
    }
    if (kind === "table") {
      return <IconTable size={14} />;
    }
    return <IconTerminal size={13} />;
  }

  const renameSql = useMemo(() => {
    if (!renameTarget) return "";
    const trimmed = renameValue.trim() || renameTarget.name;
    if (session.driver === "mysql") {
      return `RENAME TABLE ${quoteQualified(session.driver, schema, renameTarget.name)} TO ${quoteQualified(session.driver, schema, trimmed)}`;
    }
    return `ALTER TABLE ${quoteQualified(session.driver, schema, renameTarget.name)} RENAME TO ${quoteIdent(session.driver, trimmed)}`;
  }, [renameTarget, renameValue, session.driver, schema]);

  const categories: Array<{ id: ObjectCategory; label: string }> = [
    { id: "table", label: "Tables" },
    { id: "view", label: "Views" },
    ...(session.driver !== "sqlite"
      ? [
          { id: "function" as const, label: "Functions" },
          { id: "procedure" as const, label: "Procedures" },
        ]
      : []),
    { id: "trigger", label: "Triggers" },
    ...(session.driver === "postgres"
      ? [{ id: "sequence" as const, label: "Sequences" }]
      : []),
    { id: "all", label: "All" },
  ];

  const databaseChoices = useMemo(() => {
    const set = new Set<string>(dbList);
    if (database) set.add(database);
    return Array.from(set);
  }, [dbList, database]);

  return (
    <div className="objects-view">
      <div className="objects-toolbar">
        {databaseChoices.length > 0 && onChangeDatabase ? (
          <select
            className="select"
            style={{ height: 28, maxWidth: 180 }}
            value={database}
            onChange={(e) => {
              const nextDb = e.target.value;
              const nextSchema =
                session.driver === "sqlite"
                  ? "main"
                  : session.driver === "mysql"
                    ? nextDb
                    : "public";
              onChangeDatabase(nextDb, nextSchema);
            }}
            title="Switch database"
            aria-label="Database"
          >
            {databaseChoices.map((dbName) => (
              <option key={dbName} value={dbName}>
                {dbName}
              </option>
            ))}
          </select>
        ) : null}
        <div className="objects-cats" role="tablist" aria-label="Object categories">
          {categories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              className={`objects-cat-btn${category === cat.id ? " active" : ""}`}
              onClick={() => setCategory(cat.id)}
              title={`Show ${cat.label.toLowerCase()}`}
            >
              {cat.label}
            </button>
          ))}
        </div>

        <button
          className="btn sm"
          disabled={!selectedObj}
          onClick={() => selectedObj && openObject(selectedObj, false)}
          title="Open selected object"
        >
          Open
        </button>
        <button
          className="btn sm"
          disabled={!selectedObj || selectedObj.kind !== "table"}
          onClick={() => selectedObj && onOpenTable(selectedObj.name, true)}
          title="Design selected table"
        >
          <IconEdit size={12} /> Design
        </button>
        <button
          className="btn sm"
          onClick={() => (onNewTable ? onNewTable() : openCreateTableModal())}
          title="Create new table"
        >
          <IconPlus size={12} /> New
        </button>
        <button
          className="btn sm danger"
          disabled={!selectedObj}
          onClick={() => {
            if (!selectedObj) return;
            setConfirmTarget({
              title: `Drop ${selectedObj.kind}: ${selectedObj.name}`,
              message: `Permanently drop '${selectedObj.name}' from '${database}'? This cannot be undone.`,
              statements: [dropObjectSql(session.driver, schema, selectedObj)],
              confirmLabel: "Drop",
              successMessage: `Dropped '${selectedObj.name}'.`,
            });
          }}
          title="Drop selected object"
        >
          <IconTrash size={12} /> Delete
        </button>
        <button
          className="btn sm"
          onClick={() =>
            onImport(selectedObj?.kind === "table" ? selectedObj.name : undefined)
          }
          title="Import wizard"
        >
          <IconImport size={12} /> Import
        </button>
        <button
          className="btn sm"
          disabled={
            !selectedObj ||
            (selectedObj.kind !== "table" &&
              selectedObj.kind !== "view" &&
              selectedObj.kind !== "materialized_view")
          }
          onClick={() => selectedObj && onExport(selectedObj.name)}
          title="Export selected table"
        >
          <IconExport size={12} /> Export
        </button>
        <button
          className="btn sm"
          onClick={() => void load()}
          disabled={loading}
          title="Refresh objects"
        >
          <IconRefresh size={12} /> Refresh
        </button>

        <div className="spacer" style={{ flex: 1 }} />

        <div className="objects-cats" aria-label="View mode">
          <button
            type="button"
            className={`objects-cat-btn${viewMode === "list" ? " active" : ""}`}
            onClick={() => setViewMode("list")}
            title="Switch to list view"
          >
            List
          </button>
          <button
            type="button"
            className={`objects-cat-btn${viewMode === "grid" ? " active" : ""}`}
            onClick={() => setViewMode("grid")}
            title="Switch to grid view"
          >
            Grid
          </button>
        </div>

        <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
          <span
            style={{
              position: "absolute",
              left: 8,
              color: "var(--text-faint)",
              pointerEvents: "none",
              display: "inline-flex",
            }}
          >
            <IconSearch size={12} />
          </span>
          <input
            className="search-input"
            style={{ paddingLeft: 26, height: 28, minWidth: 170 }}
            placeholder="Search objects…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {error ? (
        <div style={{ padding: 12 }}>
          <Notice kind="error">{error}</Notice>
        </div>
      ) : null}

      {loading && objects.length === 0 ? (
        <div className="empty-panel">
          <span className="spinner" />
          Loading objects…
        </div>
      ) : viewMode === "list" ? (
        <div
          className="grid-wrap"
          onWheel={(event) => {
            if (event.shiftKey && Math.abs(event.deltaY) > 0 && event.deltaX === 0) {
              event.currentTarget.scrollLeft += event.deltaY;
            }
          }}
        >
          {filtered.length === 0 ? (
            <div className="grid-empty">No matching objects in {schema || database}.</div>
          ) : (
            <table className="grid">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Rows</th>
                  <th>Data Length</th>
                  <th>Engine</th>
                  <th>Created Date</th>
                  <th>Modified Date</th>
                  <th>Collation</th>
                  <th>Comment</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((obj) => {
                  const isSelected = selectedName === obj.name;
                  return (
                    <tr
                      key={`${obj.kind}-${obj.name}`}
                      className={isSelected ? "active" : ""}
                      style={
                        isSelected
                          ? { background: "var(--accent-soft)" }
                          : undefined
                      }
                      onClick={() => setSelectedName(obj.name)}
                      onDoubleClick={() => openObject(obj, false)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setSelectedName(obj.name);
                        setMenuState({ x: e.clientX, y: e.clientY, obj });
                      }}
                    >
                      <td>
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 7,
                            fontWeight: 500,
                          }}
                        >
                          {renderIcon(obj.kind)}
                          {obj.name}
                        </span>
                      </td>
                      <td className="cell-num">
                        {obj.rows !== null && obj.rows !== undefined
                          ? obj.rows.toLocaleString()
                          : ""}
                      </td>
                      <td className="cell-num">{formatBytes(obj.data_length)}</td>
                      <td>{obj.engine ?? ""}</td>
                      <td>{obj.created_at ?? ""}</td>
                      <td>{obj.updated_at ?? ""}</td>
                      <td>{obj.collation ?? ""}</td>
                      <td>{obj.comment ?? ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      ) : (
        <div className="objects-grid">
          {filtered.map((obj) => {
            const isSelected = selectedName === obj.name;
            return (
              <button
                key={`${obj.kind}-${obj.name}`}
                type="button"
                className={`object-card${isSelected ? " selected" : ""}`}
                onClick={() => setSelectedName(obj.name)}
                onDoubleClick={() => openObject(obj, false)}
                title={`${obj.name} (${obj.kind}) - double-click to open, right-click for actions`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setSelectedName(obj.name);
                  setMenuState({ x: e.clientX, y: e.clientY, obj });
                }}
              >
                {renderIcon(obj.kind)}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="truncate" style={{ fontWeight: 600, fontSize: 12.5 }}>
                    {obj.name}
                  </div>
                  <div className="object-card-meta truncate">
                    {obj.rows !== null && obj.rows !== undefined
                      ? `${obj.rows.toLocaleString()} rows`
                      : obj.kind}
                    {obj.data_length ? ` · ${formatBytes(obj.data_length)}` : ""}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      <div className="pager">
        <span>{categoryLabel(category, filtered.length)}</span>
        <span className="muted">·</span>
        <span>
          {database}
          {schema ? ` / ${schema}` : ""}
        </span>
      </div>

      {menuState ? (
        <ContextMenu
          x={menuState.x}
          y={menuState.y}
          items={buildContextItems(menuState.obj)}
          onClose={() => setMenuState(null)}
        />
      ) : null}

      {renameTarget ? (
        <Modal
          title={`Rename Table: ${renameTarget.name}`}
          onClose={() => {
            if (!ddlBusy) setRenameTarget(null);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setRenameTarget(null)}
                disabled={ddlBusy}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={ddlBusy || !renameValue.trim() || renameValue.trim() === renameTarget.name}
                onClick={() =>
                  void runStatements(
                    [renameSql],
                    `Renamed '${renameTarget.name}' to '${renameValue.trim()}'.`,
                  )
                }
              >
                {ddlBusy ? "Renaming…" : "Rename"}
              </button>
            </>
          }
        >
          <div className="row-gap">
            <label style={{ fontSize: 12 }}>
              New Table Name
              <input
                className="input"
                style={{ width: "100%", marginTop: 4 }}
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                autoFocus
              />
            </label>
            <pre
              style={{
                margin: 0,
                padding: 8,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-sm)",
                fontSize: 11.5,
                fontFamily: "var(--mono)",
              }}
            >
              {renameSql}
            </pre>
          </div>
        </Modal>
      ) : null}

      {duplicateTarget ? (
        <Modal
          title={`Duplicate Table: ${duplicateTarget.obj.name} (${
            duplicateTarget.withData ? "Structure & Data" : "Structure Only"
          })`}
          onClose={() => {
            if (!ddlBusy) setDuplicateTarget(null);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setDuplicateTarget(null)}
                disabled={ddlBusy}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={ddlBusy || !duplicateName.trim()}
                onClick={() =>
                  void runStatements(
                    duplicateTableSql(
                      session.driver,
                      schema,
                      duplicateTarget.obj.name,
                      duplicateName,
                      duplicateTarget.withData,
                    ),
                    `Duplicated '${duplicateTarget.obj.name}' to '${duplicateName.trim()}'.`,
                  )
                }
              >
                {ddlBusy ? "Duplicating…" : "Duplicate"}
              </button>
            </>
          }
        >
          <div className="row-gap">
            <label style={{ fontSize: 12 }}>
              Target Table Name
              <input
                className="input"
                style={{ width: "100%", marginTop: 4 }}
                value={duplicateName}
                onChange={(e) => setDuplicateName(e.target.value)}
                autoFocus
              />
            </label>
            <pre
              style={{
                margin: 0,
                padding: 8,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-sm)",
                fontSize: 11.5,
                fontFamily: "var(--mono)",
                whiteSpace: "pre-wrap",
              }}
            >
              {duplicateTableSql(
                session.driver,
                schema,
                duplicateTarget.obj.name,
                duplicateName || `${duplicateTarget.obj.name}_copy`,
                duplicateTarget.withData,
              ).join(";\n") + ";"}
            </pre>
          </div>
        </Modal>
      ) : null}

      {createOpen ? (
        <Modal
          title={`Create Table (${database})`}
          wide
          onClose={() => {
            if (!ddlBusy) setCreateOpen(false);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setCreateOpen(false)}
                disabled={ddlBusy}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void submitCreateTable()}
                disabled={ddlBusy}
              >
                {ddlBusy ? "Creating…" : "Create Table"}
              </button>
            </>
          }
        >
          <div className="row-gap">
            <label style={{ fontSize: 12 }}>
              Table Name
              <input
                className="input"
                style={{ width: "100%", marginTop: 4 }}
                placeholder="e.g. invoices"
                value={newTableName}
                onChange={(e) => setNewTableName(e.target.value)}
                autoFocus
              />
            </label>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 12 }}>Columns</strong>
              <button
                className="btn sm"
                onClick={() =>
                  setNewCols((prev) => [
                    ...prev,
                    { name: `col_${prev.length + 1}`, type: "TEXT", pk: false, nullable: true },
                  ])
                }
              >
                <IconPlus size={12} /> Add Column
              </button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220, overflow: "auto" }}>
              {newCols.map((col, idx) => (
                <div key={idx} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="column_name"
                    value={col.name}
                    onChange={(e) =>
                      setNewCols((prev) =>
                        prev.map((c, i) => (i === idx ? { ...c, name: e.target.value } : c)),
                      )
                    }
                  />
                  <input
                    className="input"
                    style={{ width: 150 }}
                    placeholder="TEXT / INTEGER"
                    value={col.type}
                    onChange={(e) =>
                      setNewCols((prev) =>
                        prev.map((c, i) => (i === idx ? { ...c, type: e.target.value } : c)),
                      )
                    }
                  />
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      checked={col.pk}
                      onChange={(e) =>
                        setNewCols((prev) =>
                          prev.map((c, i) => (i === idx ? { ...c, pk: e.target.checked } : c)),
                        )
                      }
                    />
                    PK
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      checked={col.nullable}
                      disabled={col.pk}
                      onChange={(e) =>
                        setNewCols((prev) =>
                          prev.map((c, i) => (i === idx ? { ...c, nullable: e.target.checked } : c)),
                        )
                      }
                    />
                    NULL
                  </label>
                  <button
                    className="btn sm ghost"
                    disabled={newCols.length <= 1}
                    onClick={() =>
                      setNewCols((prev) => prev.filter((_, i) => i !== idx))
                    }
                    title="Remove column"
                  >
                    <IconTrash size={11} />
                  </button>
                </div>
              ))}
            </div>
            <pre
              style={{
                margin: 0,
                padding: 8,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-sm)",
                fontSize: 11.5,
                fontFamily: "var(--mono)",
                maxHeight: 140,
                overflow: "auto",
              }}
            >
              {buildCreateTableDdl()}
            </pre>
          </div>
        </Modal>
      ) : null}

      {confirmTarget ? (
        <ConfirmDialog
          title={confirmTarget.title}
          message={confirmTarget.message}
          sqlPreview={confirmTarget.statements}
          confirmLabel={confirmTarget.confirmLabel}
          danger
          busy={ddlBusy}
          onConfirm={() =>
            void runStatements(confirmTarget.statements, confirmTarget.successMessage)
          }
          onCancel={() => {
            if (!ddlBusy) setConfirmTarget(null);
          }}
        />
      ) : null}
    </div>
  );
}
