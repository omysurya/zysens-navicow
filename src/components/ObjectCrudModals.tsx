import { useState } from "react";
import {
  createDatabaseSql,
  createSequenceSql,
  createTriggerSql,
  createViewSql,
  functionStarterTemplate,
  replaceViewSql,
} from "../lib/objectDdl";
import type { Driver } from "../types";
import { Modal, Notice } from "./ui";

export function CreateDatabaseModal({
  driver,
  busy,
  onSubmit,
  onClose,
}: {
  driver: Driver;
  busy: boolean;
  onSubmit: (sql: string, dbName: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const sql = createDatabaseSql(driver, name || "new_database");

  return (
    <Modal
      title="Create Database"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !name.trim()}
            onClick={() => onSubmit(createDatabaseSql(driver, name), name.trim())}
          >
            {busy ? "Creating..." : "Create Database"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        <div className="field">
          <label htmlFor="new-db-name">Database Name</label>
          <input
            id="new-db-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. analytics_prod"
            autoFocus
          />
        </div>
        <pre className="plan-box">{sql}</pre>
      </div>
    </Modal>
  );
}

export function ViewCrudModal({
  mode,
  driver,
  schema,
  initialName = "",
  busy,
  onSubmit,
  onClose,
}: {
  mode: "create" | "replace";
  driver: Driver;
  schema: string;
  initialName?: string;
  busy: boolean;
  onSubmit: (statements: string[], viewName: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [selectSql, setSelectSql] = useState("SELECT 1 AS id");
  const statements =
    mode === "replace"
      ? replaceViewSql(driver, schema, name || "my_view", selectSql)
      : [createViewSql(driver, schema, name || "my_view", selectSql)];

  return (
    <Modal
      title={mode === "replace" ? `Replace View: ${initialName}` : "Create View"}
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !name.trim() || !selectSql.trim()}
            onClick={() => onSubmit(statements, name.trim())}
          >
            {busy
              ? "Saving..."
              : mode === "replace"
                ? "Confirm Replace View"
                : "Create View"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        {mode === "replace" ? (
          <Notice kind="info">
            Replacing a view updates its SELECT definition directly in the database.
          </Notice>
        ) : null}
        <div className="field">
          <label htmlFor="view-name">View Name</label>
          <input
            id="view-name"
            value={name}
            disabled={mode === "replace"}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. v_active_orders"
            autoFocus={mode === "create"}
          />
        </div>
        <div className="field">
          <label htmlFor="view-select">SELECT Query</label>
          <textarea
            id="view-select"
            value={selectSql}
            onChange={(e) => setSelectSql(e.target.value)}
            rows={5}
          />
        </div>
        <pre className="plan-box">{statements.join(";\n") + ";"}</pre>
      </div>
    </Modal>
  );
}

export function RoutineCrudModal({
  driver,
  schema,
  busy,
  onSubmit,
  onClose,
}: {
  driver: Driver;
  schema: string;
  busy: boolean;
  onSubmit: (sql: string, name: string, kind: "function" | "procedure") => void;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<"function" | "procedure">("function");
  const [name, setName] = useState("fn_sample");
  const [ddl, setDdl] = useState(() =>
    functionStarterTemplate(driver, "function", schema, "fn_sample"),
  );

  function refreshTemplate(
    nextKind: "function" | "procedure",
    nextName: string,
  ) {
    setKind(nextKind);
    setName(nextName);
    setDdl(functionStarterTemplate(driver, nextKind, schema, nextName));
  }

  return (
    <Modal
      title="Create Function / Procedure"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !ddl.trim()}
            onClick={() => onSubmit(ddl, name.trim() || "routine", kind)}
          >
            {busy ? "Creating..." : `Create ${kind === "function" ? "Function" : "Procedure"}`}
          </button>
        </>
      }
    >
      <div className="row-gap">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="routine-kind">Kind</label>
            <select
              id="routine-kind"
              value={kind}
              onChange={(e) =>
                refreshTemplate(
                  e.target.value as "function" | "procedure",
                  name,
                )
              }
            >
              <option value="function">Function</option>
              <option value="procedure">Procedure</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="routine-name">Routine Name</label>
            <input
              id="routine-name"
              value={name}
              onChange={(e) => refreshTemplate(kind, e.target.value)}
            />
          </div>
        </div>
        <div className="field">
          <label htmlFor="routine-ddl">DDL Definition</label>
          <textarea
            id="routine-ddl"
            value={ddl}
            onChange={(e) => setDdl(e.target.value)}
            rows={8}
          />
        </div>
      </div>
    </Modal>
  );
}

export function TriggerCrudModal({
  driver,
  schema,
  tables,
  busy,
  onSubmit,
  onClose,
}: {
  driver: Driver;
  schema: string;
  tables: string[];
  busy: boolean;
  onSubmit: (sql: string, name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("trg_audit");
  const [table, setTable] = useState(tables[0] ?? "");
  const [timing, setTiming] = useState<"BEFORE" | "AFTER">("AFTER");
  const [event, setEvent] = useState<"INSERT" | "UPDATE" | "DELETE">("INSERT");
  const [body, setBody] = useState(
    driver === "postgres" ? "audit_fn()" : "SELECT 1;",
  );

  const sql = createTriggerSql(driver, schema, {
    name: name || "trg_audit",
    table: table || "target_table",
    timing,
    event,
    body,
  });

  return (
    <Modal
      title="Create Trigger"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !name.trim() || !table.trim()}
            onClick={() => onSubmit(sql, name.trim())}
          >
            {busy ? "Creating..." : "Create Trigger"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="trg-name">Trigger Name</label>
            <input
              id="trg-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </div>
          <div className="field">
            <label htmlFor="trg-table">Target Table</label>
            {tables.length > 0 ? (
              <select
                id="trg-table"
                value={table}
                onChange={(e) => setTable(e.target.value)}
              >
                {tables.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="trg-table"
                value={table}
                onChange={(e) => setTable(e.target.value)}
                placeholder="table_name"
              />
            )}
          </div>
          <div className="field">
            <label htmlFor="trg-timing">Timing</label>
            <select
              id="trg-timing"
              value={timing}
              onChange={(e) =>
                setTiming(e.target.value as "BEFORE" | "AFTER")
              }
            >
              <option value="BEFORE">BEFORE</option>
              <option value="AFTER">AFTER</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="trg-event">Event</label>
            <select
              id="trg-event"
              value={event}
              onChange={(e) =>
                setEvent(e.target.value as "INSERT" | "UPDATE" | "DELETE")
              }
            >
              <option value="INSERT">INSERT</option>
              <option value="UPDATE">UPDATE</option>
              <option value="DELETE">DELETE</option>
            </select>
          </div>
          <div className="field full">
            <label htmlFor="trg-body">
              {driver === "postgres" ? "Trigger Function Call" : "Trigger Body"}
            </label>
            <textarea
              id="trg-body"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={3}
            />
          </div>
        </div>
        <pre className="plan-box">{sql}</pre>
      </div>
    </Modal>
  );
}

export function CreateSequenceModal({
  driver,
  schema,
  busy,
  onSubmit,
  onClose,
}: {
  driver: Driver;
  schema: string;
  busy: boolean;
  onSubmit: (sql: string, name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("seq_id");
  const sql = createSequenceSql(driver, schema, name || "seq_id");

  return (
    <Modal
      title="Create Sequence"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !name.trim()}
            onClick={() => onSubmit(sql, name.trim())}
          >
            {busy ? "Creating..." : "Create Sequence"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        <div className="field">
          <label htmlFor="seq-name">Sequence Name</label>
          <input
            id="seq-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>
        <pre className="plan-box">{sql}</pre>
      </div>
    </Modal>
  );
}

export function RenameGroupModal({
  oldName,
  busy,
  onSubmit,
  onClose,
}: {
  oldName: string;
  busy: boolean;
  onSubmit: (newName: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(oldName);

  return (
    <Modal
      title={`Rename Workspace Group: ${oldName}`}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !name.trim() || name.trim() === oldName}
            onClick={() => onSubmit(name.trim())}
          >
            {busy ? "Renaming..." : "Confirm Rename"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        <Notice kind="info">
          All connections inside "{oldName}" will be moved to the renamed group.
        </Notice>
        <div className="field">
          <label htmlFor="rename-group-input">New Group Name</label>
          <input
            id="rename-group-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>
      </div>
    </Modal>
  );
}
