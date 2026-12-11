import { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import type {
  ConnectionInfo,
  DataSyncPlan,
  DbObject,
  Profile,
} from "../types";
import {
  deleteDataSyncProfile,
  loadDataSyncProfiles,
  saveDataSyncProfile,
  type DataSyncProfile,
} from "../lib/dataSyncProfiles";
import {
  IconArrowRight,
  IconDatabase,
  IconSync,
  IconTrash,
} from "./Icons";
import { useTarget } from "./Target";
import { Modal, Notice, Stat } from "./ui";
import { isSameServerAndDatabase } from "../lib/endpointSafety";

type Notify = (kind: "success" | "error" | "info", message: string) => void;
type Mode = "structure" | "data";
type WizardStep = "setup" | "tables" | "review";

function driverDisplayName(driver: string | undefined): string {
  if (!driver) return "-";
  if (driver === "mysql") return "MySQL / MariaDB";
  if (driver === "postgres") return "PostgreSQL";
  if (driver === "sqlite") return "SQLite";
  return driver;
}

export function SyncWizard({
  mode: _mode = "data",
  sessions,
  profiles = [],
  initialSessionId,
  initialDatabase,
  initialSchema,
  onClose,
  onDone,
  notify,
}: {
  mode?: Mode;
  sessions: ConnectionInfo[];
  profiles?: Profile[];
  initialSessionId?: string;
  initialDatabase?: string;
  initialSchema?: string;
  onClose: () => void;
  onDone: () => void;
  notify: Notify;
}) {
  const source = useTarget(sessions, initialSessionId, initialDatabase, initialSchema);
  const target = useTarget(sessions);

  const [step, setStep] = useState<WizardStep>("setup");
  const [insertMissing, setInsertMissing] = useState(true);
  const [deleteExtra, setDeleteExtra] = useState(false);
  const [updateDifferent, setUpdateDifferent] = useState(true);
  const [filter, setFilter] = useState("");
  const [previewLimit, setPreviewLimit] = useState(200);

  // Options modal draft
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [insertDraft, setInsertDraft] = useState(insertMissing);
  const [deleteDraft, setDeleteDraft] = useState(deleteExtra);
  const [updateDraft, setUpdateDraft] = useState(updateDifferent);
  const [filterDraft, setFilterDraft] = useState(filter);
  const [limitDraft, setLimitDraft] = useState(previewLimit);

  // Profiles
  const [savedProfiles, setSavedProfiles] = useState<DataSyncProfile[]>(() =>
    loadDataSyncProfiles(),
  );
  const [saveProfileOpen, setSaveProfileOpen] = useState(false);
  const [profileNameDraft, setProfileNameDraft] = useState("");
  const [loadProfileOpen, setLoadProfileOpen] = useState(false);

  // Step 2: Tables
  const [sourceTables, setSourceTables] = useState<DbObject[]>([]);
  const [loadingTables, setLoadingTables] = useState(false);
  const [selectedTables, setSelectedTables] = useState<Set<string>>(() => new Set());
  const [tableSearch, setTableSearch] = useState("");

  // Step 3: Plan & Execution
  const [dataPlan, setDataPlan] = useState<DataSyncPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [appliedMessage, setAppliedMessage] = useState("");

  const pendingRestoreRef = useRef<{
    srcDb?: string;
    srcSchema?: string;
    tgtDb?: string;
    tgtSchema?: string;
  } | null>(null);

  useEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending) return;
    if (pending.srcDb && source.databases.includes(pending.srcDb)) {
      source.setDatabase(pending.srcDb);
      pending.srcDb = undefined;
    }
    if (pending.srcSchema && source.schemas.includes(pending.srcSchema)) {
      source.setSchema(pending.srcSchema);
      pending.srcSchema = undefined;
    }
    if (pending.tgtDb && target.databases.includes(pending.tgtDb)) {
      target.setDatabase(pending.tgtDb);
      pending.tgtDb = undefined;
    }
    if (pending.tgtSchema && target.schemas.includes(pending.tgtSchema)) {
      target.setSchema(pending.tgtSchema);
      pending.tgtSchema = undefined;
    }
    if (!pending.srcDb && !pending.srcSchema && !pending.tgtDb && !pending.tgtSchema) {
      pendingRestoreRef.current = null;
    }
  }, [source, target]);

  const sourceSession = sessions.find((s) => s.session_id === source.sessionId);
  const targetSession = sessions.find((s) => s.session_id === target.sessionId);
  const sourceProfile = profiles.find((p) => p.id === sourceSession?.profile_id);
  const targetProfile = profiles.find((p) => p.id === targetSession?.profile_id);

  const sameTarget = isSameServerAndDatabase({
    sourceSession,
    targetSession,
    sourceProfile,
    targetProfile,
    sourceDatabase: source.database,
    targetDatabase: target.database,
  });
  const canProceedSetup = Boolean(
    source.sessionId &&
      target.sessionId &&
      source.database &&
      target.database &&
      !sameTarget,
  );

  function swapEndpoints() {
    const prevSrc = {
      sessionId: source.sessionId,
      database: source.database,
      schema: source.schema,
    };
    const prevTgt = {
      sessionId: target.sessionId,
      database: target.database,
      schema: target.schema,
    };
    pendingRestoreRef.current = {
      srcDb: prevTgt.database,
      srcSchema: prevTgt.schema,
      tgtDb: prevSrc.database,
      tgtSchema: prevSrc.schema,
    };
    source.setSessionId(prevTgt.sessionId);
    target.setSessionId(prevSrc.sessionId);
    setSourceTables([]);
    setSelectedTables(new Set());
    setDataPlan(null);
    setError("");
  }

  function validateStep1(): string | null {
    if (!source.sessionId || !target.sessionId) {
      return "Pick both a source and a target connection.";
    }
    if (!source.database || !target.database) {
      return "Pick a source and target database.";
    }
    if (sameTarget) {
      return "Source and target point to the same database and schema.";
    }
    return null;
  }

  async function goToTablesStep() {
    const problem = validateStep1();
    if (problem) {
      setError(problem);
      return;
    }
    setError("");
    setStep("tables");
    setLoadingTables(true);
    try {
      const list = await api.listObjects(source.sessionId, source.database, source.schema);
      const tablesOnly = list.filter((obj) => obj.kind === "table");
      setSourceTables(tablesOnly);
      setSelectedTables(new Set(tablesOnly.map((t) => t.name)));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoadingTables(false);
    }
  }

  function buildRequest() {
    return {
      source_database: source.database,
      source_schema: source.schema,
      target_database: target.database,
      target_schema: target.schema,
      tables: Array.from(selectedTables),
      insert_missing: insertMissing,
      update_different: updateDifferent,
      delete_extra: deleteExtra,
      filter: filter.trim() || undefined,
      preview_limit: previewLimit,
    };
  }

  async function runCompare() {
    const problem = validateStep1();
    if (problem) {
      setError(problem);
      return;
    }
    if (selectedTables.size === 0) {
      setError("Select at least one table to compare.");
      return;
    }
    setPlanning(true);
    setError("");
    setAppliedMessage("");
    try {
      const result = await api.dataPlan(
        source.sessionId,
        target.sessionId,
        buildRequest(),
      );
      setDataPlan(result);
      setStep("review");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPlanning(false);
    }
  }

  async function runApply() {
    const problem = validateStep1();
    if (problem) {
      setError(problem);
      return;
    }
    setApplying(true);
    setError("");
    setAppliedMessage("");
    try {
      const result = await api.applyDataSync(
        source.sessionId,
        target.sessionId,
        buildRequest(),
        `data-${Date.now()}`,
      );
      setAppliedMessage(
        `Inserted ${result.inserts}, updated ${result.updates}, deleted ${result.deletes} row(s) in ${result.duration_ms} ms.`,
      );
      notify(
        "success",
        `Data sync finished: +${result.inserts} ~${result.updates} -${result.deletes}.`,
      );
      onDone();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setApplying(false);
    }
  }

  async function saveScriptToFile(content: string) {
    try {
      const targetPath = await save({
        title: "Save Data Sync Script",
        defaultPath: `data_sync_${source.database}_to_${target.database}.sql`,
        filters: [{ name: "SQL Script", extensions: ["sql"] }],
      });
      if (!targetPath) return;
      const bytes = new TextEncoder().encode(content);
      await api.writeBinaryFile(targetPath, Array.from(bytes));
      notify("success", `Saved data sync script to ${targetPath}`);
    } catch (caught) {
      notify("error", errorMessage(caught));
    }
  }

  function submitSaveProfile() {
    const name = profileNameDraft.trim();
    if (!name) return;
    const next = saveDataSyncProfile({
      name,
      sourceConnectionName: sourceSession?.name ?? "",
      sourceDatabase: source.database,
      sourceSchema: source.schema,
      targetConnectionName: targetSession?.name ?? "",
      targetDatabase: target.database,
      targetSchema: target.schema,
      insertMissing,
      updateDifferent,
      deleteExtra,
      filter,
      previewLimit,
    });
    setSavedProfiles(next);
    setSaveProfileOpen(false);
    setProfileNameDraft("");
    notify("success", `Saved data sync profile '${name}'.`);
  }

  function applySavedProfile(prof: DataSyncProfile) {
    const matchedSrc = sessions.find((s) => s.name === prof.sourceConnectionName);
    const matchedTgt = sessions.find((s) => s.name === prof.targetConnectionName);
    pendingRestoreRef.current = {
      srcDb: prof.sourceDatabase,
      srcSchema: prof.sourceSchema,
      tgtDb: prof.targetDatabase,
      tgtSchema: prof.targetSchema,
    };
    if (matchedSrc) source.setSessionId(matchedSrc.session_id);
    if (matchedTgt) target.setSessionId(matchedTgt.session_id);
    setInsertMissing(prof.insertMissing);
    setUpdateDifferent(prof.updateDifferent);
    setDeleteExtra(prof.deleteExtra);
    setFilter(prof.filter);
    setPreviewLimit(prof.previewLimit);
    setLoadProfileOpen(false);
    setDataPlan(null);
    setStep("setup");
    notify("success", `Loaded profile '${prof.name}'.`);
  }

  const filteredTables = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    if (!q) return sourceTables;
    return sourceTables.filter((t) => t.name.toLowerCase().includes(q));
  }, [sourceTables, tableSearch]);

  const statements = dataPlan?.statements ?? [];
  const previewText =
    statements.length > 0
      ? statements.map((s) => (s.trim().endsWith(";") ? s : `${s};`)).join("\n\n") +
        (dataPlan?.truncated ? "\n\n-- Additional statements omitted by preview limit" : "")
      : "-- Target data already matches source for the selected tables and options.";

  const totalPendingChanges =
    (dataPlan?.inserts ?? 0) + (dataPlan?.updates ?? 0) + (dataPlan?.deletes ?? 0);

  return (
    <Modal
      title="Data Synchronization"
      wide
      onClose={() => {
        if (!planning && !applying) onClose();
      }}
      footer={
        <>
          <div style={{ display: "inline-flex", gap: 6 }}>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setProfileNameDraft(
                  `${sourceSession?.name || "src"}.${source.database} -> ${targetSession?.name || "tgt"}.${target.database}`,
                );
                setSaveProfileOpen(true);
              }}
              disabled={planning || applying}
            >
              Save Profile
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setSavedProfiles(loadDataSyncProfiles());
                setLoadProfileOpen(true);
              }}
              disabled={planning || applying}
            >
              Load Profile
            </button>
            {step !== "review" ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setInsertDraft(insertMissing);
                  setDeleteDraft(deleteExtra);
                  setUpdateDraft(updateDifferent);
                  setFilterDraft(filter);
                  setLimitDraft(previewLimit);
                  setOptionsOpen(true);
                }}
                disabled={planning || applying}
              >
                Options
              </button>
            ) : null}
          </div>
          <div className="spacer" />
          {step === "setup" ? (
            <>
              <button type="button" className="btn ghost" onClick={onClose}>
                Close
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void goToTablesStep()}
                disabled={!canProceedSetup}
                title={
                  sameTarget
                    ? "Source and target server and database must be different"
                    : "Select tables to compare"
                }
              >
                Next
              </button>
            </>
          ) : step === "tables" ? (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setStep("setup")}
                disabled={planning}
              >
                Back
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void runCompare()}
                disabled={planning || loadingTables || !canProceedSetup || selectedTables.size === 0}
              >
                {planning ? <span className="spinner" /> : <IconSync size={13} />}
                {planning ? "Comparing…" : `Compare (${selectedTables.size})`}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setStep("tables")}
                disabled={planning || applying}
              >
                Back
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void runCompare()}
                disabled={planning || applying || !canProceedSetup}
              >
                {planning ? <span className="spinner" /> : null}
                Recompare
              </button>
              <button
                type="button"
                className="btn ghost"
                onClick={onClose}
                disabled={applying}
              >
                Close
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void runApply()}
                disabled={applying || planning || !canProceedSetup || totalPendingChanges === 0}
              >
                {applying ? <span className="spinner" /> : null}
                {applying ? "Applying…" : "Apply Data Sync"}
              </button>
            </>
          )}
        </>
      }
    >
      <div className="row-gap">
        <div className="struct-banner">
          <div className="struct-banner-side right">
            <strong>{sourceSession?.name ?? "Source Connection"}</strong>
            <span className="muted">{source.database || "Source Database"}</span>
          </div>
          <span className="struct-db-pill src" title="Source database">
            <IconDatabase size={14} />
          </span>
          <IconArrowRight size={14} className="muted" />
          <span className="struct-db-pill tgt" title="Target database">
            <IconDatabase size={14} />
          </span>
          <div className="struct-banner-side left">
            <strong>{targetSession?.name ?? "Target"}</strong>
            <span className="muted">{target.database || "Database"}</span>
          </div>
        </div>

        {error ? <Notice kind="error">{error}</Notice> : null}
        {appliedMessage ? <Notice kind="ok">{appliedMessage}</Notice> : null}
        {source.error || target.error ? (
          <Notice kind="warn">{source.error || target.error}</Notice>
        ) : null}

        {step === "setup" ? (
          <>
            <div className="struct-endpoints">
              <div className="struct-endpoint-col">
                <div className="section-title" style={{ color: "var(--accent)" }}>
                  Source
                </div>
                <div className="field">
                  <label htmlFor="ds-src-conn">Connection</label>
                  <select
                    id="ds-src-conn"
                    className="select"
                    value={source.sessionId}
                    onChange={(e) => source.setSessionId(e.target.value)}
                  >
                    <option value="">Select connection…</option>
                    {sessions.map((s) => (
                      <option key={s.session_id} value={s.session_id}>
                        {s.name} ({s.driver})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="ds-src-db">Database</label>
                  <select
                    id="ds-src-db"
                    className="select"
                    value={source.database}
                    disabled={source.loading || source.databases.length === 0}
                    onChange={(e) => source.setDatabase(e.target.value)}
                  >
                    {source.databases.map((db) => (
                      <option key={db} value={db}>
                        {db}
                      </option>
                    ))}
                  </select>
                </div>
                {source.schemas.length > 1 ? (
                  <div className="field">
                    <label htmlFor="ds-src-schema">Schema</label>
                    <select
                      id="ds-src-schema"
                      className="select"
                      value={source.schema}
                      onChange={(e) => source.setSchema(e.target.value)}
                    >
                      {source.schemas.map((sc) => (
                        <option key={sc} value={sc}>
                          {sc}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>

              <div className="struct-swap-col">
                <button
                  type="button"
                  className="btn sm struct-swap-btn"
                  onClick={swapEndpoints}
                  title="Swap Source and Target"
                  disabled={!source.sessionId || !target.sessionId}
                >
                  ⇄
                </button>
              </div>

              <div className="struct-endpoint-col">
                <div className="section-title" style={{ color: "var(--accent)" }}>
                  Target
                </div>
                <div className="field">
                  <label htmlFor="ds-tgt-conn">Connection</label>
                  <select
                    id="ds-tgt-conn"
                    className="select"
                    value={target.sessionId}
                    onChange={(e) => target.setSessionId(e.target.value)}
                  >
                    <option value="">Select connection…</option>
                    {sessions.map((s) => (
                      <option key={s.session_id} value={s.session_id}>
                        {s.name} ({s.driver})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="ds-tgt-db">Database</label>
                  <select
                    id="ds-tgt-db"
                    className="select"
                    value={target.database}
                    disabled={target.loading || target.databases.length === 0}
                    onChange={(e) => target.setDatabase(e.target.value)}
                  >
                    {target.databases.map((db) => (
                      <option key={db} value={db}>
                        {db}
                      </option>
                    ))}
                  </select>
                </div>
                {target.schemas.length > 1 ? (
                  <div className="field">
                    <label htmlFor="ds-tgt-schema">Schema</label>
                    <select
                      id="ds-tgt-schema"
                      className="select"
                      value={target.schema}
                      onChange={(e) => target.setSchema(e.target.value)}
                    >
                      {target.schemas.map((sc) => (
                        <option key={sc} value={sc}>
                          {sc}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>
            </div>

            {sameTarget ? (
              <Notice kind="warn">
                Source and target are identical. Pick another database or schema.
              </Notice>
            ) : null}

            <div className="struct-info-grid">
              <div className="struct-info-card">
                <div className="section-title" style={{ color: "var(--accent)" }}>
                  Information
                </div>
                <div className="struct-info-list">
                  <div>Workspace: {sourceProfile?.group || "My Connections"}</div>
                  <div>Database Type: {driverDisplayName(sourceSession?.driver)}</div>
                  <div>Name: {sourceSession?.name || "-"}</div>
                  <div>Host: {sourceProfile?.host || "-"}</div>
                  <div>Port: {sourceProfile?.port ?? "-"}</div>
                  <div>Server Version: {sourceSession?.server_version || "-"}</div>
                </div>
              </div>
              <div className="struct-info-card">
                <div className="section-title" style={{ color: "var(--accent)" }}>
                  Information
                </div>
                <div className="struct-info-list">
                  <div>Workspace: {targetProfile?.group || "My Connections"}</div>
                  <div>Database Type: {driverDisplayName(targetSession?.driver)}</div>
                  <div>Name: {targetSession?.name || "-"}</div>
                  <div>Host: {targetProfile?.host || "-"}</div>
                  <div>Port: {targetProfile?.port ?? "-"}</div>
                  <div>Server Version: {targetSession?.server_version || "-"}</div>
                </div>
              </div>
            </div>
          </>
        ) : null}

        {step === "tables" ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <input
                className="input"
                style={{ width: 220 }}
                placeholder="Filter table name..."
                value={tableSearch}
                onChange={(e) => setTableSearch(e.target.value)}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => setSelectedTables(new Set(sourceTables.map((t) => t.name)))}
              >
                Select All
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => setSelectedTables(new Set())}
              >
                Deselect All
              </button>
              <div style={{ flex: 1 }} />
              <span className="muted" style={{ fontSize: 11.5 }}>
                {selectedTables.size} of {sourceTables.length} tables selected
              </span>
            </div>

            {loadingTables ? (
              <div className="empty-panel" style={{ minHeight: 160 }}>
                <span className="spinner" /> Loading source tables…
              </div>
            ) : (
              <div className="transfer-obj-list">
                {filteredTables.length === 0 ? (
                  <div className="muted" style={{ padding: 14, textAlign: "center" }}>
                    No tables found.
                  </div>
                ) : (
                  <div className="transfer-obj-grid" style={{ paddingLeft: 6 }}>
                    {filteredTables.map((tbl) => (
                      <label key={tbl.name} className="check-row transfer-obj-item">
                        <input
                          type="checkbox"
                          checked={selectedTables.has(tbl.name)}
                          onChange={() => {
                            setSelectedTables((prev) => {
                              const next = new Set(prev);
                              if (next.has(tbl.name)) next.delete(tbl.name);
                              else next.add(tbl.name);
                              return next;
                            });
                          }}
                        />
                        <span className="mono truncate" title={tbl.name}>
                          {tbl.name}
                        </span>
                        {typeof tbl.rows === "number" ? (
                          <span className="muted" style={{ fontSize: 10.5, marginLeft: "auto" }}>
                            {tbl.rows.toLocaleString()}
                          </span>
                        ) : null}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}

            {deleteExtra ? (
              <Notice kind="warn">
                Delete option is enabled: extra rows on target tables will be permanently removed.
              </Notice>
            ) : null}
          </>
        ) : null}

        {step === "review" && dataPlan ? (
          <>
            <div className="plan-stats">
              <Stat value={dataPlan.tables} label="Tables" />
              <Stat value={dataPlan.inserts.toLocaleString()} label="Inserts" />
              <Stat value={dataPlan.updates.toLocaleString()} label="Updates" />
              <Stat value={dataPlan.deletes.toLocaleString()} label="Deletes" />
              <Stat value={`${dataPlan.duration_ms} ms`} label="Compare Time" />
            </div>

            {dataPlan.warnings.length > 0 ? (
              <Notice kind="warn">
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {dataPlan.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </Notice>
            ) : null}

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                Deployment Script Preview ({statements.length} statements)
              </span>
              <div style={{ flex: 1 }} />
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  void navigator.clipboard.writeText(previewText);
                  notify("info", "Copied data sync script to clipboard.");
                }}
              >
                Copy Script
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => void saveScriptToFile(previewText)}
              >
                Save .sql
              </button>
            </div>
            <pre className="plan-box" style={{ maxHeight: 280 }}>
              {previewText}
            </pre>
          </>
        ) : null}
      </div>

      {optionsOpen ? (
        <Modal
          title="Options"
          onClose={() => setOptionsOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setOptionsOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  setInsertMissing(insertDraft);
                  setDeleteExtra(deleteDraft);
                  setUpdateDifferent(updateDraft);
                  setFilter(filterDraft);
                  setPreviewLimit(limitDraft);
                  setOptionsOpen(false);
                }}
              >
                OK
              </button>
            </>
          }
        >
          <div className="struct-options-tree">
            <label className="check-row">
              <input
                type="checkbox"
                checked={insertDraft}
                onChange={(e) => setInsertDraft(e.target.checked)}
              />
              <span>Insert: Insert records if the records do not exist in the destination(s)</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={deleteDraft}
                onChange={(e) => setDeleteDraft(e.target.checked)}
              />
              <span>Delete: Delete extra records from the destination(s)</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={updateDraft}
                onChange={(e) => setUpdateDraft(e.target.checked)}
              />
              <span>Update: Update the destination if the record is different from the source</span>
            </label>

            <div
              style={{
                borderTop: "1px solid var(--border-soft)",
                marginTop: 8,
                paddingTop: 10,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div className="field">
                <label htmlFor="ds-filter">WHERE filter (optional)</label>
                <input
                  id="ds-filter"
                  className="input"
                  placeholder="e.g. status = 'completed' AND created_at >= '2026-01-01'"
                  value={filterDraft}
                  onChange={(e) => setFilterDraft(e.target.value)}
                  spellCheck={false}
                />
              </div>
              <div className="field">
                <label htmlFor="ds-limit">Preview statement limit</label>
                <input
                  id="ds-limit"
                  type="number"
                  min={10}
                  max={5000}
                  className="input"
                  style={{ width: 120 }}
                  value={limitDraft}
                  onChange={(e) =>
                    setLimitDraft(Math.max(10, Number(e.target.value) || 10))
                  }
                />
              </div>
              {deleteDraft && filterDraft.trim() ? (
                <Notice kind="warn">
                  Destructive delete with a WHERE filter may remove target rows that do not
                  match the source filter.
                </Notice>
              ) : null}
            </div>
          </div>
        </Modal>
      ) : null}

      {saveProfileOpen ? (
        <Modal
          title="Save Data Sync Profile"
          onClose={() => setSaveProfileOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setSaveProfileOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={!profileNameDraft.trim()}
                onClick={submitSaveProfile}
              >
                Save
              </button>
            </>
          }
        >
          <div className="field">
            <label htmlFor="ds-profile-name">Profile Name</label>
            <input
              id="ds-profile-name"
              className="input"
              value={profileNameDraft}
              onChange={(e) => setProfileNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitSaveProfile();
              }}
              autoFocus
            />
          </div>
        </Modal>
      ) : null}

      {loadProfileOpen ? (
        <Modal
          title="Load Data Sync Profile"
          onClose={() => setLoadProfileOpen(false)}
          footer={
            <button
              type="button"
              className="btn ghost"
              onClick={() => setLoadProfileOpen(false)}
            >
              Close
            </button>
          }
        >
          {savedProfiles.length === 0 ? (
            <div className="muted" style={{ padding: 12 }}>
              No saved data sync profiles yet.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {savedProfiles.map((prof) => (
                <div key={prof.id} className="struct-profile-row">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>{prof.name}</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      {prof.sourceConnectionName}.{prof.sourceDatabase} →{" "}
                      {prof.targetConnectionName}.{prof.targetDatabase}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={() => applySavedProfile(prof)}
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    title="Delete profile"
                    onClick={() => setSavedProfiles(deleteDataSyncProfile(prof.id))}
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </Modal>
      ) : null}
    </Modal>
  );
}
