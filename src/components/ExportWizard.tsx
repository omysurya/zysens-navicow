import { useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import { quoteQualified } from "../lib/objectDdl";
import { exportResultToBytes } from "../lib/spreadsheetExport";
import type { ConnectionInfo, ExportFormat, ExportSummary } from "../types";
import { IconExport, IconDownload } from "./Icons";
import { Modal, Notice } from "./ui";

type Notify = (kind: "success" | "error" | "info", message: string) => void;
type WizardExportFormat = ExportFormat | "xlsx" | "xls";

const extensions: Record<WizardExportFormat, string> = {
  xlsx: "xlsx",
  xls: "xls",
  csv: "csv",
  json: "json",
  ndjson: "ndjson",
  sql: "sql",
};

export function ExportWizard({
  session,
  database,
  schema,
  table,
  initialFormat,
  initialStructureOnly,
  onClose,
  notify,
}: {
  session: ConnectionInfo;
  database: string;
  schema: string;
  table?: string;
  initialFormat?: WizardExportFormat;
  initialStructureOnly?: boolean;
  onClose: () => void;
  notify: Notify;
}) {
  const [format, setFormat] = useState<WizardExportFormat>(initialFormat ?? "csv");
  const [path, setPath] = useState("");
  const [includeHeader, setIncludeHeader] = useState(true);
  const [includeCreate, setIncludeCreate] = useState(true);
  const [pretty, setPretty] = useState(true);
  const [nullAsEmpty, setNullAsEmpty] = useState(false);
  const [limit, setLimit] = useState(initialStructureOnly ? "0" : "");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<ExportSummary | null>(null);

  async function pickFile() {
    try {
      const selected = await save({
        title: "Export data",
        defaultPath: `${table || "export"}.${extensions[format]}`,
        filters: [
          {
            name: `${format.toUpperCase()} file`,
            extensions: [extensions[format]],
          },
        ],
      });
      if (typeof selected === "string") setPath(selected);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function run() {
    if (!path) {
      setError("Choose an output file first.");
      return;
    }
    setRunning(true);
    setError("");
    setSummary(null);
    try {
      if (format === "xlsx" || format === "xls") {
        if (!table) {
          setError("Choose a table to export.");
          return;
        }
        const maxRows = limit.trim() ? Math.max(1, Number(limit)) : 100_000;
        const sql = `SELECT * FROM ${quoteQualified(session.driver, schema, table)}`;
        const queryRes = await api.executeSql(session.session_id, database, sql, maxRows);
        const stmt = queryRes.results[0];
        if (!stmt) {
          setError("No result set returned for export.");
          return;
        }
        const bytes = exportResultToBytes(stmt, format, table);
        await api.writeBinaryFile(path, Array.from(bytes));
        const outSummary: ExportSummary = {
          rows: stmt.rows.length,
          bytes: bytes.length,
          path,
          duration_ms: queryRes.elapsed_ms,
          truncated: stmt.truncated,
        };
        setSummary(outSummary);
        notify(
          "success",
          `Exported ${outSummary.rows.toLocaleString()} rows to ${outSummary.path}.`,
        );
        return;
      }

      const result = await api.exportData(
        session.session_id,
        {
          format,
          output_path: path,
          database,
          schema,
          table: table ?? null,
          query: null,
          delimiter: format === "csv" ? "," : undefined,
          include_header: includeHeader,
          include_create: format === "sql" ? includeCreate : false,
          pretty,
          null_as_empty: nullAsEmpty,
          limit: limit.trim() ? Math.max(0, Number(limit)) : undefined,
        },
        `export-${Date.now()}`,
      );
      setSummary(result);
      notify(
        "success",
        `Exported ${result.rows.toLocaleString()} rows to ${result.path}.`,
      );
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Modal
      title="Export data"
      subtitle={
        table
          ? `${session.name} · ${schema ? `${schema}.` : ""}${table}`
          : `${session.name} · ${database}`
      }
      wide
      onClose={onClose}
      footer={
        <>
          <span className="toolbar-label">
            {format === "sql" ? "Portable INSERT statements" : "Streamed to disk"}
          </span>
          <div className="spacer" />
          <button className="btn ghost" onClick={onClose} disabled={running}>
            Close
          </button>
          <button className="btn primary" onClick={() => void run()} disabled={running}>
            {running ? <span className="spinner" /> : <IconExport size={14} />}
            {running ? "Exporting…" : "Start export"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        {error ? <Notice kind="error">{error}</Notice> : null}
        {summary ? (
          <Notice kind="ok">
            Wrote {summary.rows.toLocaleString()} rows ({formatBytes(summary.bytes)}) to{" "}
            <span className="mono">{summary.path}</span> in {summary.duration_ms} ms.
            {summary.truncated ? " The row limit truncated the export." : ""}
          </Notice>
        ) : null}

        <div className="form-grid">
          <div className="field">
            <label htmlFor="export-format">Format</label>
            <select
              id="export-format"
              value={format}
              onChange={(event) => {
                const nextFmt = event.target.value as WizardExportFormat;
                setFormat(nextFmt);
                setPath((prev) =>
                  prev
                    ? prev.replace(/\.(xlsx|xls|csv|json|ndjson|sql)$/i, `.${extensions[nextFmt]}`)
                    : prev,
                );
              }}
            >
              <option value="xlsx">Excel Workbook (.xlsx)</option>
              <option value="xls">Excel 2003 XML (.xls)</option>
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
              <option value="ndjson">NDJSON</option>
              <option value="sql">SQL</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="export-limit">Row limit</label>
            <input
              id="export-limit"
              type="number"
              min={0}
              value={limit}
              placeholder={format === "sql" ? "All rows (0 = structure only)" : "All rows"}
              onChange={(event) => setLimit(event.target.value)}
            />
          </div>
          <div className="field full">
            <label htmlFor="export-path">Output file</label>
            <div className="inline grow">
              <input
                id="export-path"
                value={path}
                placeholder={`/path/to/export.${extensions[format]}`}
                onChange={(event) => setPath(event.target.value)}
                spellCheck={false}
              />
              <button className="btn" onClick={() => void pickFile()}>
                <IconDownload size={13} /> Choose…
              </button>
            </div>
          </div>
        </div>

        <div className="section">
          <div className="section-title">Options</div>
          <div className="form-grid">
            {format === "csv" ? (
              <div className="check-row">
                <input
                  id="export-header"
                  type="checkbox"
                  checked={includeHeader}
                  onChange={(event) => setIncludeHeader(event.target.checked)}
                />
                <label htmlFor="export-header">Write column names as header</label>
              </div>
            ) : null}
            {format === "json" ? (
              <div className="check-row">
                <input
                  id="export-pretty"
                  type="checkbox"
                  checked={pretty}
                  onChange={(event) => setPretty(event.target.checked)}
                />
                <label htmlFor="export-pretty">Pretty print JSON</label>
              </div>
            ) : null}
            {format === "sql" ? (
              <div className="check-row">
                <input
                  id="export-create"
                  type="checkbox"
                  checked={includeCreate}
                  onChange={(event) => setIncludeCreate(event.target.checked)}
                />
                <label htmlFor="export-create">Include CREATE TABLE</label>
              </div>
            ) : null}
            <div className="check-row">
              <input
                id="export-null"
                type="checkbox"
                checked={nullAsEmpty}
                onChange={(event) => setNullAsEmpty(event.target.checked)}
              />
              <label htmlFor="export-null">Write NULL as empty string</label>
            </div>
          </div>
        </div>

        <Notice>
          Exporting uses the same read-only query as the data grid. Values are
          rendered as text; binary columns are hex encoded.
        </Notice>
      </div>
    </Modal>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
