import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import {
  autoLayoutTables,
  createSampleModel,
  generateModelDdl,
  modelFromTableSchemas,
  nextModelId,
  syncLogicalToPhysical,
  type Cardinality,
  type ModelColumn,
  type ModelDialect,
  type ModelTable,
  type ModelViewMode,
  type SchemaModel,
} from "../lib/modelSchema";
import { loadNamingConvention } from "../lib/namingRules";
import { parseSqlToModel } from "../lib/sqlModelParser";
import type { ConnectionInfo } from "../types";
import {
  IconDatabase,
  IconDiagram,
  IconExport,
  IconImport,
  IconLayers,
  IconPlus,
  IconTrash,
} from "./Icons";
import { Modal, Notice } from "./ui";

interface ModelTabProps {
  sessions: ConnectionInfo[];
  initialSessionId?: string;
  initialDatabase?: string;
  initialSchema?: string;
  autoReverse?: boolean;
  notify: (kind: "success" | "error" | "info", message: string) => void;
}

type ModalMode = "reverse" | "import_sql" | "export_ddl" | null;

const DOMAIN_TYPES = [
  "Identifier",
  "Text",
  "Number",
  "Money",
  "Timestamp",
  "Flag",
  "Json",
  "Custom",
];

const CARD_WIDTH = 240;

export function ModelTab({
  sessions,
  initialSessionId,
  initialDatabase,
  initialSchema,
  autoReverse = false,
  notify,
}: ModelTabProps) {
  const [model, setModel] = useState<SchemaModel>(() => {
    if (autoReverse && initialSessionId) {
      const sess = sessions.find((s) => s.session_id === initialSessionId);
      const dialect: ModelDialect =
        sess?.driver === "mysql"
          ? "mysql"
          : sess?.driver === "sqlite"
            ? "sqlite"
            : "postgres";
      return {
        name: initialDatabase || sess?.name || "Database Model",
        dialect,
        tables: [],
        relations: [],
      };
    }
    return createSampleModel();
  });
  const [viewMode, setViewMode] = useState<ModelViewMode>("hybrid");
  const [selectedTableId, setSelectedTableId] = useState<string | null>(
    () => model.tables[0]?.id ?? null,
  );
  const [modal, setModal] = useState<ModalMode>(null);
  const didAutoReverseRef = useRef(false);

  // Dragging state for ER cards
  const dragRef = useRef<{
    tableId: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  // Reverse DB modal state
  const [revSessionId, setRevSessionId] = useState<string>(
    initialSessionId ?? sessions[0]?.session_id ?? "",
  );
  const [revDatabases, setRevDatabases] = useState<string[]>([]);
  const [revDatabase, setRevDatabase] = useState<string>(initialDatabase ?? "");
  const [revSchemas, setRevSchemas] = useState<string[]>([]);
  const [revSchema, setRevSchema] = useState<string>("");
  const [revLoading, setRevLoading] = useState(false);

  // Import SQL modal state
  const [sqlInput, setSqlInput] = useState("");
  const [sqlMerge, setSqlMerge] = useState(false);

  // New relation form state in inspector
  const [newRelFromCol, setNewRelFromCol] = useState("");
  const [newRelToTableId, setNewRelToTableId] = useState("");
  const [newRelToCol, setNewRelToCol] = useState("");
  const [newRelCard, setNewRelCard] = useState<Cardinality>("1:N");

  useEffect(() => {
    if (!revSessionId && sessions.length > 0) {
      setRevSessionId(sessions[0].session_id);
      setRevDatabase(sessions[0].current_database);
    }
  }, [revSessionId, sessions]);

  useEffect(() => {
    if (!autoReverse || !initialSessionId || didAutoReverseRef.current) return;
    didAutoReverseRef.current = true;
    setRevLoading(true);
    void (async () => {
      try {
        const session = sessions.find((s) => s.session_id === initialSessionId);
        let db = initialDatabase || session?.current_database || "";
        if (!db) {
          const dbs = await api.listDatabases(initialSessionId);
          db = dbs[0] ?? "";
        }
        let sc = initialSchema ?? "";
        if (!sc && db) {
          const schemas = await api.listSchemas(initialSessionId, db);
          sc = schemas[0] ?? "";
        }
        setRevDatabase(db);
        setRevSchema(sc);
        const objects = await api.listObjects(initialSessionId, db, sc);
        const tableObjects = objects.filter((obj) => obj.kind === "table");
        if (tableObjects.length === 0) {
          notify("info", "No tables found in the selected database/schema.");
          return;
        }
        const schemas = await Promise.all(
          tableObjects.map((obj) =>
            api.getTableSchema(initialSessionId, db, obj.schema, obj.name),
          ),
        );
        const dialect: ModelDialect =
          session?.driver === "mysql"
            ? "mysql"
            : session?.driver === "sqlite"
              ? "sqlite"
              : "postgres";
        const reversed = modelFromTableSchemas(
          schemas,
          dialect,
          db || session?.name || "Reversed Model",
        );
        setModel(reversed);
        setSelectedTableId(reversed.tables[0]?.id ?? null);
        notify(
          "success",
          `Reversed ${reversed.tables.length} tables and ${reversed.relations.length} inferred relations.`,
        );
      } catch (caught) {
        notify("error", errorMessage(caught));
      } finally {
        setRevLoading(false);
      }
    })();
  }, [autoReverse, initialSessionId, initialDatabase, initialSchema, sessions, notify]);

  useEffect(() => {
    if (modal !== "reverse" || !revSessionId) return;
    let cancelled = false;
    void (async () => {
      try {
        const dbs = await api.listDatabases(revSessionId);
        if (cancelled) return;
        setRevDatabases(dbs);
        const chosenDb =
          dbs.includes(revDatabase) ? revDatabase : dbs[0] ?? revDatabase;
        setRevDatabase(chosenDb);
        if (chosenDb) {
          const schemas = await api.listSchemas(revSessionId, chosenDb);
          if (cancelled) return;
          setRevSchemas(schemas);
          setRevSchema(schemas[0] ?? "");
        }
      } catch (caught) {
        if (!cancelled) notify("error", errorMessage(caught));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [modal, revSessionId, revDatabase, notify]);

  useEffect(() => {
    function onMouseMove(event: MouseEvent) {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      setModel((prev) => ({
        ...prev,
        tables: prev.tables.map((t) =>
          t.id === drag.tableId
            ? {
                ...t,
                x: Math.max(12, drag.origX + dx),
                y: Math.max(12, drag.origY + dy),
              }
            : t,
        ),
      }));
    }

    function onMouseUp() {
      dragRef.current = null;
    }

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, []);

  const selectedTable =
    model.tables.find((t) => t.id === selectedTableId) ?? null;

  useEffect(() => {
    if (!selectedTable) return;
    setNewRelFromCol(selectedTable.columns[0]?.physicalName ?? "");
    const other = model.tables.find((t) => t.id !== selectedTable.id);
    setNewRelToTableId(other?.id ?? "");
    setNewRelToCol(other?.columns[0]?.physicalName ?? "");
  }, [selectedTableId]); // eslint-disable-line react-hooks/exhaustive-deps

  const ddlPreview = useMemo(() => generateModelDdl(model), [model]);

  const fkColumnKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const rel of model.relations) {
      keys.add(`${rel.fromTableId}:${rel.fromColumn}`);
    }
    return keys;
  }, [model.relations]);

  function addTable() {
    const idx = model.tables.length + 1;
    const id = nextModelId("tbl");
    const newTbl: ModelTable = {
      id,
      physicalName: `entity_${idx}`,
      logicalName: `Entity ${idx}`,
      x: 60 + ((idx - 1) % 3) * 290,
      y: 60 + Math.floor((idx - 1) / 3) * 240,
      columns: [
        {
          id: nextModelId("col"),
          physicalName: "id",
          logicalName: "ID",
          physicalType: "BIGINT",
          domainType: "Identifier",
          nullable: false,
          isPrimaryKey: true,
        },
      ],
    };
    setModel((prev) => ({ ...prev, tables: [...prev.tables, newTbl] }));
    setSelectedTableId(id);
  }

  function updateTable(tableId: string, patch: Partial<ModelTable>) {
    setModel((prev) => ({
      ...prev,
      tables: prev.tables.map((t) => (t.id === tableId ? { ...t, ...patch } : t)),
    }));
  }

  function deleteTable(tableId: string) {
    setModel((prev) => ({
      ...prev,
      tables: prev.tables.filter((t) => t.id !== tableId),
      relations: prev.relations.filter(
        (r) => r.fromTableId !== tableId && r.toTableId !== tableId,
      ),
    }));
    if (selectedTableId === tableId) {
      setSelectedTableId(null);
    }
  }

  function addColumn(tableId: string) {
    const tbl = model.tables.find((t) => t.id === tableId);
    if (!tbl) return;
    const idx = tbl.columns.length + 1;
    const newCol: ModelColumn = {
      id: nextModelId("col"),
      physicalName: `field_${idx}`,
      logicalName: `Field ${idx}`,
      physicalType: "VARCHAR(255)",
      domainType: "Text",
      nullable: true,
      isPrimaryKey: false,
    };
    updateTable(tableId, { columns: [...tbl.columns, newCol] });
  }

  function updateColumn(
    tableId: string,
    colId: string,
    patch: Partial<ModelColumn>,
  ) {
    setModel((prev) => ({
      ...prev,
      tables: prev.tables.map((t) => {
        if (t.id !== tableId) return t;
        return {
          ...t,
          columns: t.columns.map((c) => (c.id === colId ? { ...c, ...patch } : c)),
        };
      }),
    }));
  }

  function deleteColumn(tableId: string, colId: string) {
    setModel((prev) => ({
      ...prev,
      tables: prev.tables.map((t) =>
        t.id === tableId
          ? { ...t, columns: t.columns.filter((c) => c.id !== colId) }
          : t,
      ),
    }));
  }

  function addRelation() {
    if (!selectedTable || !newRelFromCol || !newRelToTableId || !newRelToCol) {
      return;
    }
    const id = nextModelId("rel");
    setModel((prev) => ({
      ...prev,
      relations: [
        ...prev.relations,
        {
          id,
          name: `fk_${selectedTable.physicalName}_${newRelFromCol}`,
          fromTableId: selectedTable.id,
          fromColumn: newRelFromCol,
          toTableId: newRelToTableId,
          toColumn: newRelToCol,
          cardinality: newRelCard,
        },
      ],
    }));
  }

  function deleteRelation(relId: string) {
    setModel((prev) => ({
      ...prev,
      relations: prev.relations.filter((r) => r.id !== relId),
    }));
  }

  async function runReverseDb() {
    if (!revSessionId) return;
    setRevLoading(true);
    try {
      const objects = await api.listObjects(revSessionId, revDatabase, revSchema);
      const tableObjects = objects.filter((obj) => obj.kind === "table");
      if (tableObjects.length === 0) {
        notify("info", "No tables found in the selected database/schema.");
        setRevLoading(false);
        return;
      }
      const schemas = await Promise.all(
        tableObjects.map((obj) =>
          api.getTableSchema(revSessionId, revDatabase, obj.schema, obj.name),
        ),
      );
      const session = sessions.find((s) => s.session_id === revSessionId);
      const dialect: ModelDialect =
        session?.driver === "mysql"
          ? "mysql"
          : session?.driver === "sqlite"
            ? "sqlite"
            : "postgres";
      const reversed = modelFromTableSchemas(
        schemas,
        dialect,
        revDatabase || session?.name || "Reversed Model",
      );
      setModel(reversed);
      setSelectedTableId(reversed.tables[0]?.id ?? null);
      setModal(null);
      notify(
        "success",
        `Reversed ${reversed.tables.length} tables and ${reversed.relations.length} inferred relations.`,
      );
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setRevLoading(false);
    }
  }

  function runImportSql() {
    if (!sqlInput.trim()) {
      notify("error", "Paste or load a SQL script first.");
      return;
    }
    const parsed = parseSqlToModel(sqlInput, model.dialect);
    if (parsed.tables.length === 0) {
      notify("error", "No CREATE TABLE statements were found in the SQL script.");
      return;
    }
    setModel((prev) => {
      if (!sqlMerge) {
        return {
          ...prev,
          tables: parsed.tables,
          relations: parsed.relations,
        };
      }
      const mergedTables = autoLayoutTables([...prev.tables, ...parsed.tables]);
      return {
        ...prev,
        tables: mergedTables,
        relations: [...prev.relations, ...parsed.relations],
      };
    });
    setSelectedTableId(parsed.tables[0]?.id ?? null);
    setModal(null);
    const warnSuffix =
      parsed.warnings.length > 0 ? ` (${parsed.warnings.length} warning(s))` : "";
    notify(
      "success",
      `Imported ${parsed.tables.length} tables and ${parsed.relations.length} relations${warnSuffix}.`,
    );
  }

  function onSqlFileSelected(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setSqlInput(reader.result);
      }
    };
    reader.readAsText(file);
  }

  const canvasHeight = useMemo(() => {
    const maxY = model.tables.reduce((acc, t) => Math.max(acc, t.y + 280), 800);
    return Math.max(900, maxY);
  }, [model.tables]);

  const canvasWidth = useMemo(() => {
    const maxX = model.tables.reduce((acc, t) => Math.max(acc, t.x + 320), 1200);
    return Math.max(1400, maxX);
  }, [model.tables]);

  return (
    <div className="tab-content" style={{ display: "flex", flexDirection: "column" }}>
      <div className="editor-toolbar" style={{ flexWrap: "wrap", gap: 6 }}>
        <span className="chip">
          <IconDiagram size={13} /> {model.name}
        </span>

        <div style={{ display: "inline-flex", gap: 2 }}>
          {(["hybrid", "physical", "logical"] as const).map((mode) => (
            <button
              key={mode}
              className={`btn sm${viewMode === mode ? " primary" : " ghost"}`}
              onClick={() => setViewMode(mode)}
              title={`Switch to ${mode} model view`}
            >
              {mode.charAt(0).toUpperCase() + mode.slice(1)}
            </button>
          ))}
        </div>

        <select
          className="select"
          value={model.dialect}
          onChange={(event) =>
            setModel((prev) => ({
              ...prev,
              dialect: event.target.value as ModelDialect,
            }))
          }
          title="Target SQL dialect"
        >
          <option value="postgres">PostgreSQL</option>
          <option value="mysql">MySQL</option>
          <option value="sqlite">SQLite</option>
        </select>

        <div className="spacer" />

        <button className="btn sm" onClick={addTable} title="Add entity table">
          <IconPlus size={12} /> Table
        </button>
        <button
          className="btn sm"
          onClick={() =>
            setModel((prev) => ({ ...prev, tables: autoLayoutTables(prev.tables) }))
          }
          title="Auto-arrange tables on canvas"
        >
          Auto Layout
        </button>
        <button
          className="btn sm"
          onClick={() => {
            const convention = loadNamingConvention();
            setModel((prev) => syncLogicalToPhysical(prev, convention));
            notify("info", `Applied ${convention} naming rules to physical names.`);
          }}
          title="Sync logical names to physical names using active naming convention"
        >
          <IconLayers size={12} /> Apply Naming
        </button>
        <button
          className="btn sm"
          onClick={() => setModal("reverse")}
          disabled={sessions.length === 0}
          title={
            sessions.length === 0
              ? "Connect to a database first"
              : "Reverse-engineer schema from a live database"
          }
        >
          <IconDatabase size={12} /> Reverse DB
        </button>
        <button
          className="btn sm"
          onClick={() => setModal("import_sql")}
          title="Import CREATE TABLE SQL into this model"
        >
          <IconImport size={12} /> Import SQL
        </button>
        <button
          className="btn sm primary"
          onClick={() => setModal("export_ddl")}
          title="Generate CREATE TABLE DDL script"
        >
          <IconExport size={12} /> Export DDL
        </button>
      </div>

      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        {/* ER Diagram Canvas */}
        <div
          style={{
            flex: 1,
            position: "relative",
            overflow: "auto",
            background: "var(--bg-elevated)",
          }}
          onClick={() => setSelectedTableId(null)}
        >
          <div
            style={{
              position: "relative",
              width: canvasWidth,
              height: canvasHeight,
            }}
          >
            {model.tables.length === 0 ? (
              <div
                style={{
                  position: "sticky",
                  top: 0,
                  left: 0,
                  padding: 40,
                  color: "var(--text-faint)",
                  fontSize: 13,
                }}
              >
                {revLoading
                  ? "Loading schema from active connection..."
                  : "No tables found in this database. Click + Table or Import SQL to start."}
              </div>
            ) : null}
            <svg
              width={canvasWidth}
              height={canvasHeight}
              style={{
                position: "absolute",
                inset: 0,
                pointerEvents: "none",
              }}
            >
              {model.relations.map((rel) => {
                const fromTbl = model.tables.find((t) => t.id === rel.fromTableId);
                const toTbl = model.tables.find((t) => t.id === rel.toTableId);
                if (!fromTbl || !toTbl) return null;

                const fromCenterX = fromTbl.x + CARD_WIDTH / 2;
                const toCenterX = toTbl.x + CARD_WIDTH / 2;
                const fromRight = fromCenterX < toCenterX;
                const x1 = fromRight ? fromTbl.x + CARD_WIDTH : fromTbl.x;
                const x2 = fromRight ? toTbl.x : toTbl.x + CARD_WIDTH;
                const y1 = fromTbl.y + 44;
                const y2 = toTbl.y + 44;
                const dx = Math.max(50, Math.abs(x2 - x1) * 0.45);
                const c1x = fromRight ? x1 + dx : x1 - dx;
                const c2x = fromRight ? x2 - dx : x2 + dx;
                const midX = (x1 + x2) / 2;
                const midY = (y1 + y2) / 2;

                return (
                  <g key={rel.id}>
                    <path
                      d={`M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth={1.6}
                      strokeOpacity={0.7}
                    />
                    <circle cx={x1} cy={y1} r={3.5} fill="var(--accent)" />
                    <circle cx={x2} cy={y2} r={3.5} fill="var(--warn)" />
                    <rect
                      x={midX - 18}
                      y={midY - 10}
                      width={36}
                      height={18}
                      rx={4}
                      fill="var(--panel)"
                      stroke="var(--border)"
                    />
                    <text
                      x={midX}
                      y={midY + 3}
                      textAnchor="middle"
                      fontSize={10}
                      fill="var(--text-dim)"
                    >
                      {rel.cardinality}
                    </text>
                  </g>
                );
              })}
            </svg>

            {model.tables.map((tbl) => {
              const selected = tbl.id === selectedTableId;
              return (
                <div
                  key={tbl.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedTableId(tbl.id);
                  }}
                  style={{
                    position: "absolute",
                    left: tbl.x,
                    top: tbl.y,
                    width: CARD_WIDTH,
                    background: "var(--panel)",
                    border: selected
                      ? "1.5px solid var(--accent)"
                      : "1px solid var(--border)",
                    borderRadius: "var(--radius-sm)",
                    boxShadow: "0 8px 24px rgba(0, 0, 0, 0.35)",
                    overflow: "hidden",
                  }}
                >
                  <div
                    onMouseDown={(event) => {
                      event.stopPropagation();
                      setSelectedTableId(tbl.id);
                      dragRef.current = {
                        tableId: tbl.id,
                        startX: event.clientX,
                        startY: event.clientY,
                        origX: tbl.x,
                        origY: tbl.y,
                      };
                    }}
                    style={{
                      padding: "8px 10px",
                      background: "var(--panel-2)",
                      borderBottom: "1px solid var(--border-soft)",
                      cursor: "grab",
                      userSelect: "none",
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 650,
                        fontSize: 12.5,
                        color: "var(--text)",
                      }}
                    >
                      {viewMode === "physical" ? tbl.physicalName : tbl.logicalName}
                    </div>
                    {viewMode === "hybrid" ? (
                      <div
                        style={{
                          fontSize: 11,
                          color: "var(--text-faint)",
                          fontFamily: "var(--mono)",
                        }}
                      >
                        {tbl.physicalName}
                      </div>
                    ) : null}
                  </div>

                  <div style={{ padding: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
                    {tbl.columns.map((col) => {
                      const isFk = fkColumnKeys.has(`${tbl.id}:${col.physicalName}`);
                      return (
                        <div
                          key={col.id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                            fontSize: 11.5,
                            padding: "2px 4px",
                            borderRadius: 4,
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 4,
                                color: "var(--text)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {col.isPrimaryKey ? (
                                <span className="badge pk">PK</span>
                              ) : null}
                              {isFk ? <span className="badge">FK</span> : null}
                              <span>
                                {viewMode === "physical"
                                  ? col.physicalName
                                  : col.logicalName}
                              </span>
                            </div>
                            {viewMode === "hybrid" ? (
                              <div
                                style={{
                                  fontSize: 10.5,
                                  color: "var(--text-faint)",
                                  fontFamily: "var(--mono)",
                                }}
                              >
                                {col.physicalName}
                              </div>
                            ) : null}
                          </div>
                          <span
                            style={{
                              fontSize: 10.5,
                              color: "var(--text-dim)",
                              fontFamily:
                                viewMode === "logical" ? "var(--font)" : "var(--mono)",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {viewMode === "logical" ? col.domainType : col.physicalType}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right Inspector Panel */}
        <aside
          style={{
            width: 330,
            borderLeft: "1px solid var(--border-soft)",
            background: "var(--bg-elevated)",
            overflow: "auto",
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          {selectedTable ? (
            <>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <span style={{ fontWeight: 650 }}>Table Inspector</span>
                <button
                  className="btn sm danger"
                  onClick={() => deleteTable(selectedTable.id)}
                  title="Delete table from model"
                >
                  <IconTrash size={12} /> Delete
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <label style={{ fontSize: 11, color: "var(--text-dim)" }}>
                  Logical Name
                  <input
                    className="input"
                    style={{ width: "100%", marginTop: 3 }}
                    value={selectedTable.logicalName}
                    onChange={(e) =>
                      updateTable(selectedTable.id, { logicalName: e.target.value })
                    }
                  />
                </label>
                <label style={{ fontSize: 11, color: "var(--text-dim)" }}>
                  Physical Name
                  <input
                    className="input"
                    style={{ width: "100%", marginTop: 3, fontFamily: "var(--mono)" }}
                    value={selectedTable.physicalName}
                    onChange={(e) =>
                      updateTable(selectedTable.id, { physicalName: e.target.value })
                    }
                    spellCheck={false}
                  />
                </label>
                <label style={{ fontSize: 11, color: "var(--text-dim)" }}>
                  Description
                  <input
                    className="input"
                    style={{ width: "100%", marginTop: 3 }}
                    value={selectedTable.description ?? ""}
                    onChange={(e) =>
                      updateTable(selectedTable.id, { description: e.target.value })
                    }
                    placeholder="Business purpose of this entity"
                  />
                </label>
              </div>

              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginTop: 4,
                }}
              >
                <span style={{ fontWeight: 650, fontSize: 12 }}>
                  Columns ({selectedTable.columns.length})
                </span>
                <button
                  className="btn sm"
                  onClick={() => addColumn(selectedTable.id)}
                >
                  <IconPlus size={12} /> Add Column
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {selectedTable.columns.map((col) => (
                  <div
                    key={col.id}
                    style={{
                      border: "1px solid var(--border-soft)",
                      borderRadius: "var(--radius-sm)",
                      padding: 8,
                      background: "var(--panel)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="input"
                        style={{ flex: 1, minWidth: 0 }}
                        value={col.logicalName}
                        onChange={(e) =>
                          updateColumn(selectedTable.id, col.id, {
                            logicalName: e.target.value,
                          })
                        }
                        placeholder="Logical name"
                      />
                      <input
                        className="input"
                        style={{ flex: 1, minWidth: 0, fontFamily: "var(--mono)" }}
                        value={col.physicalName}
                        onChange={(e) =>
                          updateColumn(selectedTable.id, col.id, {
                            physicalName: e.target.value,
                          })
                        }
                        placeholder="physical_name"
                        spellCheck={false}
                      />
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="input"
                        style={{ flex: 1, minWidth: 0, fontFamily: "var(--mono)" }}
                        value={col.physicalType}
                        onChange={(e) =>
                          updateColumn(selectedTable.id, col.id, {
                            physicalType: e.target.value,
                          })
                        }
                        placeholder="VARCHAR(255)"
                        spellCheck={false}
                      />
                      <select
                        className="select"
                        value={col.domainType}
                        onChange={(e) =>
                          updateColumn(selectedTable.id, col.id, {
                            domainType: e.target.value,
                          })
                        }
                      >
                        {DOMAIN_TYPES.map((dom) => (
                          <option key={dom} value={dom}>
                            {dom}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        fontSize: 11.5,
                      }}
                    >
                      <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                        <input
                          type="checkbox"
                          checked={col.isPrimaryKey}
                          onChange={(e) =>
                            updateColumn(selectedTable.id, col.id, {
                              isPrimaryKey: e.target.checked,
                              nullable: e.target.checked ? false : col.nullable,
                            })
                          }
                        />
                        PK
                      </label>
                      <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                        <input
                          type="checkbox"
                          checked={col.nullable}
                          disabled={col.isPrimaryKey}
                          onChange={(e) =>
                            updateColumn(selectedTable.id, col.id, {
                              nullable: e.target.checked,
                            })
                          }
                        />
                        NULL
                      </label>
                      <div style={{ flex: 1 }} />
                      <button
                        className="btn sm ghost"
                        onClick={() => deleteColumn(selectedTable.id, col.id)}
                        title="Remove column"
                      >
                        <IconTrash size={11} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ marginTop: 4 }}>
                <div style={{ fontWeight: 650, fontSize: 12, marginBottom: 6 }}>
                  Relations
                </div>
                {model.relations
                  .filter(
                    (r) =>
                      r.fromTableId === selectedTable.id ||
                      r.toTableId === selectedTable.id,
                  )
                  .map((rel) => {
                    const fromT = model.tables.find((t) => t.id === rel.fromTableId);
                    const toT = model.tables.find((t) => t.id === rel.toTableId);
                    return (
                      <div
                        key={rel.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 11.5,
                          padding: "4px 6px",
                          background: "var(--panel)",
                          borderRadius: 4,
                          marginBottom: 4,
                        }}
                      >
                        <span className="truncate">
                          {fromT?.physicalName}.{rel.fromColumn} → {toT?.physicalName}.
                          {rel.toColumn} ({rel.cardinality})
                        </span>
                        <button
                          className="btn sm ghost"
                          onClick={() => deleteRelation(rel.id)}
                          title="Delete relation"
                        >
                          <IconTrash size={11} />
                        </button>
                      </div>
                    );
                  })}

                {model.tables.length > 1 ? (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      padding: 8,
                      border: "1px solid var(--border-soft)",
                      borderRadius: "var(--radius-sm)",
                      marginTop: 6,
                    }}
                  >
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                      Add Relation from {selectedTable.physicalName}
                    </div>
                    <select
                      className="select"
                      value={newRelFromCol}
                      onChange={(e) => setNewRelFromCol(e.target.value)}
                    >
                      {selectedTable.columns.map((c) => (
                        <option key={c.id} value={c.physicalName}>
                          {c.physicalName}
                        </option>
                      ))}
                    </select>
                    <select
                      className="select"
                      value={newRelToTableId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setNewRelToTableId(nextId);
                        const tbl = model.tables.find((t) => t.id === nextId);
                        setNewRelToCol(tbl?.columns[0]?.physicalName ?? "");
                      }}
                    >
                      {model.tables
                        .filter((t) => t.id !== selectedTable.id)
                        .map((t) => (
                          <option key={t.id} value={t.id}>
                            → {t.physicalName}
                          </option>
                        ))}
                    </select>
                    <div style={{ display: "flex", gap: 6 }}>
                      <select
                        className="select"
                        style={{ flex: 1 }}
                        value={newRelToCol}
                        onChange={(e) => setNewRelToCol(e.target.value)}
                      >
                        {(
                          model.tables.find((t) => t.id === newRelToTableId)?.columns ??
                          []
                        ).map((c) => (
                          <option key={c.id} value={c.physicalName}>
                            {c.physicalName}
                          </option>
                        ))}
                      </select>
                      <select
                        className="select"
                        value={newRelCard}
                        onChange={(e) =>
                          setNewRelCard(e.target.value as Cardinality)
                        }
                      >
                        <option value="1:N">1:N</option>
                        <option value="1:1">1:1</option>
                        <option value="N:M">N:M</option>
                      </select>
                    </div>
                    <button className="btn sm" onClick={addRelation}>
                      <IconPlus size={12} /> Add Relation
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <div style={{ color: "var(--text-faint)", fontSize: 12 }}>
              Click a table card on the canvas to inspect or edit its logical & physical
              fields, or drag its header to rearrange the ER diagram.
            </div>
          )}
        </aside>
      </div>

      {/* Reverse Database Modal */}
      {modal === "reverse" ? (
        <Modal
          title="Reverse Database to Model"
          onClose={() => setModal(null)}
          footer={
            <>
              <button className="btn" onClick={() => setModal(null)}>
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void runReverseDb()}
                disabled={revLoading || !revSessionId}
              >
                {revLoading ? "Importing…" : "Reverse Engineer"}
              </button>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <Notice kind="info">
              Imports tables, columns, primary keys, and infers foreign-key relations
              from <code>*_id</code> columns into a hybrid logical/physical model.
            </Notice>
            <label style={{ fontSize: 12 }}>
              Connection
              <select
                className="select"
                style={{ width: "100%", marginTop: 4 }}
                value={revSessionId}
                onChange={(e) => setRevSessionId(e.target.value)}
              >
                {sessions.map((s) => (
                  <option key={s.session_id} value={s.session_id}>
                    {s.name} ({s.driver})
                  </option>
                ))}
              </select>
            </label>
            <label style={{ fontSize: 12 }}>
              Database
              <select
                className="select"
                style={{ width: "100%", marginTop: 4 }}
                value={revDatabase}
                onChange={(e) => setRevDatabase(e.target.value)}
              >
                {revDatabases.map((db) => (
                  <option key={db} value={db}>
                    {db}
                  </option>
                ))}
              </select>
            </label>
            {revSchemas.length > 0 ? (
              <label style={{ fontSize: 12 }}>
                Schema
                <select
                  className="select"
                  style={{ width: "100%", marginTop: 4 }}
                  value={revSchema}
                  onChange={(e) => setRevSchema(e.target.value)}
                >
                  {revSchemas.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        </Modal>
      ) : null}

      {/* Import SQL into Model Modal */}
      {modal === "import_sql" ? (
        <Modal
          title="Import SQL into Model"
          onClose={() => setModal(null)}
          wide
          footer={
            <>
              <button className="btn" onClick={() => setModal(null)}>
                Cancel
              </button>
              <button className="btn primary" onClick={runImportSql}>
                Parse & Import
              </button>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <input type="file" accept=".sql,.txt" onChange={onSqlFileSelected} />
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={sqlMerge}
                  onChange={(e) => setSqlMerge(e.target.checked)}
                />
                Merge with existing canvas tables
              </label>
            </div>
            <textarea
              className="sql-editor"
              style={{
                width: "100%",
                minHeight: 260,
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-sm)",
                padding: 10,
              }}
              value={sqlInput}
              onChange={(e) => setSqlInput(e.target.value)}
              placeholder="Paste CREATE TABLE / ALTER TABLE FOREIGN KEY DDL here..."
              spellCheck={false}
            />
          </div>
        </Modal>
      ) : null}

      {/* Export DDL Modal */}
      {modal === "export_ddl" ? (
        <Modal
          title={`Generated ${model.dialect.toUpperCase()} DDL`}
          onClose={() => setModal(null)}
          wide
          footer={
            <>
              <button className="btn" onClick={() => setModal(null)}>
                Close
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  void navigator.clipboard.writeText(ddlPreview);
                  notify("success", "DDL copied to clipboard.");
                }}
              >
                Copy SQL
              </button>
            </>
          }
        >
          <pre
            style={{
              margin: 0,
              padding: 12,
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              maxHeight: 380,
              overflow: "auto",
              fontSize: 12,
              fontFamily: "var(--mono)",
            }}
          >
            {ddlPreview}
          </pre>
        </Modal>
      ) : null}
    </div>
  );
}
