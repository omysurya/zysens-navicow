import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import type {
  ConnectionInfo,
  ImportFormat,
  ImportPreviewResponse,
  ImportSummary,
} from "../types";
import { IconImport, IconUpload } from "./Icons";
import { Modal, Notice } from "./ui";
import { TargetFields, useTarget } from "./Target";

type Notify = (kind: "success" | "error" | "info", message: string) => void;

const extensions: Record<ImportFormat, string[]> = {
  csv: ["csv", "tsv", "txt"],
  json: ["json"],
  ndjson: ["ndjson", "jsonl"],
  sql: ["sql"],
};

export function ImportWizard({
  session,
  database,
  schema,
  table,
  onClose,
  onDone,
  notify,
}: {
  session: ConnectionInfo;
  database: string;
  schema: string;
  table?: string;
  onClose: () => void;
  onDone: () => void;
  notify: Notify;
}) {
  const target = useTarget([session], session.session_id, database, schema);
  const [format, setFormat] = useState<ImportFormat>("csv");
  const [path, setPath] = useState("");
  const [tableName, setTableName] = useState(table ?? "");
  const [delimiter, setDelimiter] = useState(",");
  const [hasHeader, setHasHeader] = useState(true);
  const [createTable, setCreateTable] = useState(!table);
  const [truncate, setTruncate] = useState(false);
  const [emptyAsNull, setEmptyAsNull] = useState(true);
  const [batchSize, setBatchSize] = useState(250);
  const [compatMode, setCompatMode] = useState(true);
  const [disableForeignKeys, setDisableForeignKeys] = useState(true);
  const [continueOnError, setContinueOnError] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [preview, setPreview] = useState<ImportPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const needsTable = format !== "sql";

  async function pickFile() {
    try {
      const selected = await open({
        title: "Select import file",
        multiple: false,
        directory: false,
        filters: [
          { name: `${format.toUpperCase()} file`, extensions: extensions[format] },
          { name: "All files", extensions: ["*"] },
        ],
      });
      if (typeof selected === "string") {
        setPath(selected);
        setPreview(null); // reset preview when file changes
        if (!tableName) {
          const base = selected.split(/[\\/]/).pop() ?? "";
          const stem = base.replace(/\.[^.]+$/, "");
          if (stem) setTableName(stem);
        }
      }
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function previewFile() {
    if (!path) {
      setError("Choose an input file first.");
      return;
    }
    setPreviewLoading(true);
    setError("");
    setPreview(null);
    try {
      const result = await api.previewImport(
        session.session_id,
        format,
        path,
        format === "csv" ? delimiter : undefined,
        hasHeader,
        10,
      );
      setPreview(result);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPreviewLoading(false);
    }
  }

  async function run() {
    if (!path) {
      setError("Choose an input file first.");
      return;
    }
    if (needsTable && !tableName.trim()) {
      setError("Target table is required.");
      return;
    }
    setRunning(true);
    setError("");
    setSummary(null);
    try {
      const result = await api.importData(
        session.session_id,
        {
          format,
          input_path: path,
          database: target.database,
          schema: target.schema,
          table: tableName.trim(),
          delimiter: format === "csv" ? delimiter : undefined,
          has_header: hasHeader,
          create_table: createTable,
          truncate,
          empty_as_null: emptyAsNull,
          batch_size: batchSize,
          compat_mode: compatMode,
          disable_foreign_keys: disableForeignKeys,
          continue_on_error: continueOnError,
        },
        `import-${Date.now()}`,
      );
      setSummary(result);
      notify(
        "success",
        format === "sql"
          ? `Executed ${result.rows} SQL statements.`
          : `Imported ${result.rows} rows into ${result.table}.`,
      );
      onDone();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Modal
      title="Import data"
      subtitle={`${session.name} · ${target.database || "pick a database"}`}
      wide
      onClose={onClose}
      footer={
        <>
          <span className="toolbar-label">
            {format === "sql" ? "Runs a SQL script" : "Streams rows in batches"}
          </span>
          <div className="spacer" />
          <button className="btn ghost" onClick={onClose} disabled={running}>
            Close
          </button>
          {preview ? null : (
            <button
              className="btn"
              onClick={() => void previewFile()}
              disabled={running || previewLoading || !path}
            >
              {previewLoading ? <span className="spinner" /> : <IconUpload size={14} />}
              {previewLoading ? "Previewing…" : "Preview file"}
            </button>
          )}
          <button className="btn primary" onClick={() => void run()} disabled={running}>
            {running ? <span className="spinner" /> : <IconImport size={14} />}
            {running ? "Importing…" : "Start import"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        {error ? <Notice kind="error">{error}</Notice> : null}
        {summary ? (
          <Notice kind="ok">
            {format === "sql" ? (
              <>
                Executed <strong>{summary.rows.toLocaleString()}</strong> SQL
                statements in {summary.duration_ms} ms.
              </>
            ) : (
              <>
                Imported {summary.rows.toLocaleString()} rows into{" "}
                <strong>{summary.table}</strong>
                {summary.created_table ? " (table created)" : ""} in{" "}
                {summary.duration_ms} ms.
              </>
            )}
            {summary.warnings.length > 0 ? (
              <ul>
                {summary.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            ) : null}
          </Notice>
        ) : null}

        <TargetFields label="Target" sessions={[session]} target={target} />

        <div className="form-grid">
          <div className="field">
            <label htmlFor="import-format">Format</label>
            <select
              id="import-format"
              value={format}
              onChange={(event) => {
                setFormat(event.target.value as ImportFormat);
                setPreview(null);
              }}
            >
              <option value="csv">CSV / TSV</option>
              <option value="json">JSON (array of objects)</option>
              <option value="ndjson">NDJSON (one object per line)</option>
              <option value="sql">SQL script</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="import-table">
              {needsTable ? "Target table" : "Table (optional, for truncate)"}
            </label>
            <input
              id="import-table"
              value={tableName}
              placeholder="orders"
              onChange={(event) => setTableName(event.target.value)}
            />
          </div>
          <div className="field full">
            <label htmlFor="import-file">Input file</label>
            <div className="inline grow">
              <input
                id="import-file"
                value={path}
                placeholder="/path/to/data.csv"
                onChange={(event) => {
                  setPath(event.target.value);
                  setPreview(null);
                }}
                spellCheck={false}
              />
              <button className="btn" onClick={() => void pickFile()}>
                <IconUpload size={13} /> Browse…
              </button>
            </div>
          </div>
        </div>

        {format === "csv" ? (
          <div className="form-grid">
            <div className="field">
              <label htmlFor="import-delimiter">Delimiter</label>
              <input
                id="import-delimiter"
                value={delimiter}
                maxLength={2}
                onChange={(event) => {
                  setDelimiter(event.target.value || ",");
                  setPreview(null);
                }}
              />
            </div>
            <div className="check-row" style={{ alignItems: "flex-end" }}>
              <input
                id="import-header"
                type="checkbox"
                checked={hasHeader}
                onChange={(event) => {
                  setHasHeader(event.target.checked);
                  setPreview(null);
                }}
              />
              <label htmlFor="import-header">First row contains column names</label>
            </div>
          </div>
        ) : null}

        <div className="section">
          <div className="section-title">Options</div>
          {format === "sql" ? (
            <div className="form-grid">
              <div className="check-row" style={{ gridColumn: "1 / -1" }}>
                <input
                  id="import-compat"
                  type="checkbox"
                  checked={compatMode}
                  onChange={(event) => setCompatMode(event.target.checked)}
                />
                <label htmlFor="import-compat">
                  phpMyAdmin / MariaDB / MySQL compatibility mode (DELIMITER, BOM,
                  Latin1, collations, DEFINER)
                </label>
              </div>
              <div className="check-row">
                <input
                  id="import-fk"
                  type="checkbox"
                  checked={disableForeignKeys}
                  onChange={(event) => setDisableForeignKeys(event.target.checked)}
                />
                <label htmlFor="import-fk">
                  Disable foreign key checks during import
                </label>
              </div>
              <div className="check-row">
                <input
                  id="import-continue"
                  type="checkbox"
                  checked={continueOnError}
                  onChange={(event) => setContinueOnError(event.target.checked)}
                />
                <label htmlFor="import-continue">
                  Continue on error (log failed statements as warnings)
                </label>
              </div>
              <div className="check-row">
                <input
                  id="import-truncate"
                  type="checkbox"
                  checked={truncate}
                  onChange={(event) => setTruncate(event.target.checked)}
                />
                <label htmlFor="import-truncate">Delete existing rows first</label>
              </div>
            </div>
          ) : (
            <>
              <div className="form-grid">
                <div className="check-row">
                  <input
                    id="import-create"
                    type="checkbox"
                    checked={createTable}
                    onChange={(event) => setCreateTable(event.target.checked)}
                  />
                  <label htmlFor="import-create">
                    Create table when it does not exist
                  </label>
                </div>
                <div className="check-row">
                  <input
                    id="import-truncate"
                    type="checkbox"
                    checked={truncate}
                    onChange={(event) => setTruncate(event.target.checked)}
                  />
                  <label htmlFor="import-truncate">Delete existing rows first</label>
                </div>
                <div className="check-row">
                  <input
                    id="import-empty"
                    type="checkbox"
                    checked={emptyAsNull}
                    onChange={(event) => setEmptyAsNull(event.target.checked)}
                  />
                  <label htmlFor="import-empty">Treat empty strings as NULL</label>
                </div>
                <div className="field">
                  <label htmlFor="import-batch">Rows per batch</label>
                  <input
                    id="import-batch"
                    type="number"
                    min={1}
                    max={2000}
                    value={batchSize}
                    onChange={(event) =>
                      setBatchSize(Math.max(1, Number(event.target.value) || 1))
                    }
                  />
                </div>
              </div>
              {createTable ? (
                <div style={{ marginTop: 12 }}>
                  <Notice>
                    Column types are inferred from the first 2,000 rows. Large
                    files with mixed values may need a pre-created table for exact
                    types.
                  </Notice>
                </div>
              ) : null}
            </>
          )}
        </div>

        {preview ? (
          <div className="section">
            <div className="section-title">
              Preview (first {preview.row_count_preview} rows)
            </div>
            <div style={{ overflowX: "auto", maxHeight: 300, overflowY: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr>
                    {preview.headers.map((header, index) => (
                      <th
                        key={index}
                        style={{
                          border: "1px solid var(--border)",
                          padding: "6px 8px",
                          textAlign: "left",
                          fontSize: 12,
                          background: "var(--muted-bg)",
                        }}
                        title={preview.inferred_types[index] ?? "TEXT"}
                      >
                        {header}
                        <span
                          style={{
                            fontSize: 10,
                            color: "var(--muted)",
                            marginLeft: 4,
                            fontFamily: "ui-monospace, SFMono-Regular, monospace",
                          }}
                        >
                          {preview.inferred_types[index] ?? "TEXT"}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (
                        <td
                          key={cellIndex}
                          style={{
                            border: "1px solid var(--border)",
                            padding: "4px 8px",
                            fontSize: 12,
                            fontFamily: "ui-monospace, SFMono-Regular, monospace",
                          }}
                          title={cell}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.headers.length !== preview.inferred_types.length ? (
              <Notice kind="warn">Column types could not be inferred for all columns.</Notice>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
