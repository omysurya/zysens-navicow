import { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import type {
  ConnectionInfo,
  DbObject,
  Driver,
  MaskingRule,
  MaskMethod,
  ObjectKind,
  Profile,
  TransferOptions,
  TransferSummary,
} from "../types";
import {
  DEFAULT_TRANSFER_OPTIONS,
  deleteTransferProfile,
  loadTransferProfiles,
  saveTransferProfile,
  type TransferProfile,
} from "../lib/transferProfiles";
import {
  IconArrowRight,
  IconDatabase,
  IconFile,
  IconTrash,
  IconTransfer,
} from "./Icons";
import { useTarget } from "./Target";
import { Modal, Notice, Stat } from "./ui";
import { isSameServerAndDatabase } from "../lib/endpointSafety";

type Notify = (kind: "success" | "error" | "info", message: string) => void;
type WizardStep = "setup" | "objects" | "summary";
type TargetMode = "connection" | "file";

function driverDisplayName(driver: string | undefined): string {
  if (!driver) return "-";
  if (driver === "mysql") return "MySQL / MariaDB";
  if (driver === "postgres") return "PostgreSQL";
  if (driver === "sqlite") return "SQLite";
  return driver;
}

function objectKindGroupLabel(kind: ObjectKind): string {
  switch (kind) {
    case "table":
      return "Tables";
    case "view":
      return "Views";
    case "function":
      return "Functions";
    case "procedure":
      return "Procedures";
    case "trigger":
      return "Triggers";
    default:
      return "Other";
  }
}

export function TransferWizard({
  sessions,
  profiles,
  initialSessionId,
  initialDatabase,
  initialSchema,
  onClose,
  onDone,
  notify,
}: {
  sessions: ConnectionInfo[];
  profiles: Profile[];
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
  const [targetMode, setTargetMode] = useState<TargetMode>("connection");
  const [filePath, setFilePath] = useState("");
  const [fileDialect, setFileDialect] = useState<Driver>("mysql");

  const [createTables, setCreateTables] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [dropExisting, setDropExisting] = useState(true);
  const [truncate, setTruncate] = useState(false);
  const [batchSize, setBatchSize] = useState(1000);
  const [options, setOptions] = useState<TransferOptions>(() => ({
    ...DEFAULT_TRANSFER_OPTIONS,
  }));

  // Options modal draft
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [optDraft, setOptDraft] = useState<TransferOptions>(options);
  const [createTablesDraft, setCreateTablesDraft] = useState(createTables);
  const [includeDataDraft, setIncludeDataDraft] = useState(includeData);
  const [dropExistingDraft, setDropExistingDraft] = useState(dropExisting);
  const [truncateDraft, setTruncateDraft] = useState(truncate);

  // Profiles
  const [savedProfiles, setSavedProfiles] = useState<TransferProfile[]>(() =>
    loadTransferProfiles(),
  );
  const [saveProfileOpen, setSaveProfileOpen] = useState(false);
  const [profileNameDraft, setProfileNameDraft] = useState("");
  const [loadProfileOpen, setLoadProfileOpen] = useState(false);

  // Step 2: Source objects & masking
  const [sourceObjects, setSourceObjects] = useState<DbObject[]>([]);
  const [loadingObjects, setLoadingObjects] = useState(false);
  const [selectedObjects, setSelectedObjects] = useState<Set<string>>(() => new Set());
  const [objectSearch, setObjectSearch] = useState("");
  const [showMasking, setShowMasking] = useState(false);
  const [maskingRules, setMaskingRules] = useState<MaskingRule[]>([]);
  const [maskTable, setMaskTable] = useState("");
  const [maskColumn, setMaskColumn] = useState("");
  const [maskMethod, setMaskMethod] = useState<MaskMethod>("substitute");
  const [maskParameter, setMaskParameter] = useState("");

  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<TransferSummary | null>(null);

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

  useEffect(() => {
    if (sourceSession?.driver && !filePath) {
      setFileDialect(sourceSession.driver);
    }
  }, [sourceSession?.driver, filePath]);

  const sameTarget =
    targetMode === "connection" &&
    isSameServerAndDatabase({
      sourceSession,
      targetSession,
      sourceProfile,
      targetProfile,
      sourceDatabase: source.database,
      targetDatabase: target.database,
    });
  const canProceedSetup =
    targetMode === "connection"
      ? Boolean(
          source.sessionId &&
            source.database &&
            target.sessionId &&
            target.database &&
            !sameTarget,
        )
      : Boolean(source.sessionId && source.database && filePath.trim());

  function objectKey(obj: DbObject): string {
    return `${obj.kind}:${obj.name}`;
  }

  function swapEndpoints() {
    if (targetMode !== "connection") return;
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
    setSourceObjects([]);
    setSelectedObjects(new Set());
    setError("");
  }

  function validateStep1(): string | null {
    if (!source.sessionId || !source.database) {
      return "Pick a source connection and database.";
    }
    if (targetMode === "connection") {
      if (!target.sessionId || !target.database) {
        return "Pick a target connection and database.";
      }
      if (sameTarget) {
        return "Source and target point to the same database and schema.";
      }
    } else {
      if (!filePath.trim()) {
        return "Pick a target SQL file path.";
      }
    }
    return null;
  }

  async function goToObjectsStep() {
    const problem = validateStep1();
    if (problem) {
      setError(problem);
      return;
    }
    setError("");
    setStep("objects");
    setLoadingObjects(true);
    try {
      const list = await api.listObjects(source.sessionId, source.database, source.schema);
      const transferable = list.filter(
        (obj) =>
          obj.kind === "table" ||
          obj.kind === "view" ||
          obj.kind === "function" ||
          obj.kind === "procedure" ||
          obj.kind === "trigger",
      );
      setSourceObjects(transferable);
      const initialSel = new Set<string>();
      for (const obj of transferable) {
        if (obj.kind === "table") {
          initialSel.add(objectKey(obj));
        }
      }
      setSelectedObjects(initialSel);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoadingObjects(false);
    }
  }

  async function browseOutputFile() {
    try {
      const chosen = await save({
        title: "Save Data Transfer SQL File",
        defaultPath: `${source.database || "transfer"}_${new Date().toISOString().slice(0, 10)}.sql`,
        filters: [{ name: "SQL Script", extensions: ["sql"] }],
      });
      if (chosen) setFilePath(chosen);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  const groupedObjects = useMemo(() => {
    const q = objectSearch.trim().toLowerCase();
    const kinds: ObjectKind[] = ["table", "view", "function", "procedure", "trigger"];
    return kinds
      .map((kind) => {
        const items = sourceObjects.filter(
          (obj) => obj.kind === kind && (!q || obj.name.toLowerCase().includes(q)),
        );
        return { kind, label: objectKindGroupLabel(kind), items };
      })
      .filter((g) => g.items.length > 0);
  }, [sourceObjects, objectSearch]);

  const selectedCounts = useMemo(() => {
    const tables: string[] = [];
    const views: string[] = [];
    const functions: string[] = [];
    const procedures: string[] = [];
    const triggers: string[] = [];
    for (const obj of sourceObjects) {
      if (!selectedObjects.has(objectKey(obj))) continue;
      if (obj.kind === "table") tables.push(obj.name);
      else if (obj.kind === "view") views.push(obj.name);
      else if (obj.kind === "function") functions.push(obj.name);
      else if (obj.kind === "procedure") procedures.push(obj.name);
      else if (obj.kind === "trigger") triggers.push(obj.name);
    }
    return { tables, views, functions, procedures, triggers };
  }, [sourceObjects, selectedObjects]);

  const totalSelectedCount =
    selectedCounts.tables.length +
    selectedCounts.views.length +
    selectedCounts.functions.length +
    selectedCounts.procedures.length +
    selectedCounts.triggers.length;

  async function runTransfer() {
    if (totalSelectedCount === 0) {
      setError("Select at least one table or object to transfer.");
      return;
    }
    setRunning(true);
    setError("");
    setSummary(null);
    const req = {
      source_database: source.database,
      source_schema: source.schema,
      target_database: targetMode === "connection" ? target.database : source.database,
      target_schema: targetMode === "connection" ? target.schema : "",
      tables: selectedCounts.tables,
      views: selectedCounts.views,
      functions: selectedCounts.functions,
      procedures: selectedCounts.procedures,
      triggers: selectedCounts.triggers,
      create_tables: createTables,
      drop_existing: createTables && dropExisting,
      truncate: !dropExisting && truncate,
      include_data: includeData,
      batch_size: batchSize,
      masking_rules: maskingRules,
      options,
    };

    try {
      const result =
        targetMode === "connection"
          ? await api.transferData(
              source.sessionId,
              target.sessionId,
              req,
              `transfer-${Date.now()}`,
            )
          : await api.transferToFile(
              source.sessionId,
              filePath.trim(),
              fileDialect,
              req,
              `transfer-file-${Date.now()}`,
            );
      setSummary(result);
      setStep("summary");
      notify(
        "success",
        targetMode === "connection"
          ? `Transferred ${result.rows.toLocaleString()} rows across ${result.tables} table(s).`
          : `Exported ${result.rows.toLocaleString()} rows to SQL file.`,
      );
      onDone();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setRunning(false);
    }
  }

  function submitSaveProfile() {
    const name = profileNameDraft.trim();
    if (!name) return;
    const next = saveTransferProfile({
      name,
      sourceConnectionName: sourceSession?.name ?? "",
      sourceDatabase: source.database,
      sourceSchema: source.schema,
      targetMode,
      targetConnectionName: targetSession?.name ?? "",
      targetDatabase: target.database,
      targetSchema: target.schema,
      filePath,
      fileDialect,
      createTables,
      includeData,
      dropExisting,
      truncate,
      batchSize,
      options,
    });
    setSavedProfiles(next);
    setSaveProfileOpen(false);
    setProfileNameDraft("");
    notify("success", `Saved data transfer profile '${name}'.`);
  }

  function applySavedProfile(prof: TransferProfile) {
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
    setTargetMode(prof.targetMode);
    setFilePath(prof.filePath);
    setFileDialect(prof.fileDialect);
    setCreateTables(prof.createTables);
    setIncludeData(prof.includeData);
    setDropExisting(prof.dropExisting);
    setTruncate(prof.truncate);
    setBatchSize(prof.batchSize);
    setOptions({ ...DEFAULT_TRANSFER_OPTIONS, ...prof.options });
    setLoadProfileOpen(false);
    setStep("setup");
    notify("success", `Loaded profile '${prof.name}'.`);
  }

  const fileDisplayName = filePath.split(/[/\\]/).pop() || "output.sql";

  return (
    <Modal
      title="Data Transfer"
      wide
      onClose={() => {
        if (!running) onClose();
      }}
      footer={
        <>
          <div style={{ display: "inline-flex", gap: 6 }}>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setProfileNameDraft(
                  `${sourceSession?.name || "src"}.${source.database} -> ${
                    targetMode === "connection"
                      ? `${targetSession?.name || "tgt"}.${target.database}`
                      : fileDisplayName
                  }`,
                );
                setSaveProfileOpen(true);
              }}
              disabled={running}
            >
              Save Profile
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setSavedProfiles(loadTransferProfiles());
                setLoadProfileOpen(true);
              }}
              disabled={running}
            >
              Load Profile
            </button>
            {step !== "summary" ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setOptDraft({ ...options });
                  setCreateTablesDraft(createTables);
                  setIncludeDataDraft(includeData);
                  setDropExistingDraft(dropExisting);
                  setTruncateDraft(truncate);
                  setOptionsOpen(true);
                }}
                disabled={running}
              >
                Option
              </button>
            ) : null}
          </div>
          <div className="spacer" />
          {step === "setup" ? (
            <>
              <button type="button" className="btn ghost" onClick={onClose} disabled={running}>
                Close
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void goToObjectsStep()}
                disabled={running || !canProceedSetup}
                title={
                  sameTarget
                    ? "Source and target server and database must be different"
                    : "Select objects to transfer"
                }
              >
                Next
              </button>
            </>
          ) : step === "objects" ? (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setStep("setup")}
                disabled={running}
              >
                Back
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void runTransfer()}
                disabled={running || loadingObjects || !canProceedSetup || totalSelectedCount === 0}
              >
                {running ? <span className="spinner" /> : <IconTransfer size={13} />}
                {running ? "Transferring…" : `Start (${totalSelectedCount})`}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setStep("objects")}
              >
                Back
              </button>
              <button type="button" className="btn primary" onClick={onClose}>
                Close
              </button>
            </>
          )}
        </>
      }
    >
      <div className="row-gap">
        <div className="struct-banner">
          <div className="struct-banner-side right">
            <strong>{sourceSession?.name ?? "Select Source"}</strong>
            <span className="muted">{source.database || "-"}</span>
          </div>
          <span className="struct-db-pill src" title="Source database">
            <IconDatabase size={14} />
          </span>
          <IconArrowRight size={14} className="muted" />
          <span className="struct-db-pill tgt" title="Target">
            {targetMode === "connection" ? <IconDatabase size={14} /> : <IconFile size={14} />}
          </span>
          <div className="struct-banner-side left">
            <strong>
              {targetMode === "connection"
                ? (targetSession?.name ?? "Select Target")
                : "SQL File"}
            </strong>
            <span className="muted">
              {targetMode === "connection" ? target.database || "-" : fileDisplayName}
            </span>
          </div>
        </div>

        {error ? <Notice kind="error">{error}</Notice> : null}
        {source.error || (targetMode === "connection" && target.error) ? (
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
                  <label htmlFor="dt-src-conn">Connection</label>
                  <select
                    id="dt-src-conn"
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
                  <label htmlFor="dt-src-db">Database</label>
                  <select
                    id="dt-src-db"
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
                    <label htmlFor="dt-src-schema">Schema</label>
                    <select
                      id="dt-src-schema"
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
                  disabled={targetMode !== "connection" || !source.sessionId || !target.sessionId}
                >
                  ⇄
                </button>
              </div>

              <div className="struct-endpoint-col">
                <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  <span className="section-title" style={{ color: "var(--accent)", margin: 0 }}>
                    Target
                  </span>
                  <div className="transfer-radio-row">
                    <label>
                      <input
                        type="radio"
                        name="dt-target-mode"
                        checked={targetMode === "connection"}
                        onChange={() => setTargetMode("connection")}
                      />
                      Connection
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="dt-target-mode"
                        checked={targetMode === "file"}
                        onChange={() => setTargetMode("file")}
                      />
                      File
                    </label>
                  </div>
                </div>

                {targetMode === "connection" ? (
                  <>
                    <div className="field">
                      <label htmlFor="dt-tgt-conn">Connection</label>
                      <select
                        id="dt-tgt-conn"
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
                      <label htmlFor="dt-tgt-db">Database</label>
                      <select
                        id="dt-tgt-db"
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
                        <label htmlFor="dt-tgt-schema">Schema</label>
                        <select
                          id="dt-tgt-schema"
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
                  </>
                ) : (
                  <>
                    <div className="field">
                      <label htmlFor="dt-file-path">Output SQL File</label>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          id="dt-file-path"
                          className="input"
                          style={{ flex: 1 }}
                          placeholder="/path/to/transfer.sql"
                          value={filePath}
                          onChange={(e) => setFilePath(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void browseOutputFile()}
                        >
                          Browse…
                        </button>
                      </div>
                    </div>
                    <div className="field">
                      <label htmlFor="dt-file-dialect">SQL Dialect</label>
                      <select
                        id="dt-file-dialect"
                        className="select"
                        value={fileDialect}
                        onChange={(e) => setFileDialect(e.target.value as Driver)}
                      >
                        <option value="mysql">MySQL / MariaDB</option>
                        <option value="postgres">PostgreSQL</option>
                        <option value="sqlite">SQLite</option>
                      </select>
                    </div>
                  </>
                )}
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
                {targetMode === "connection" ? (
                  <div className="struct-info-list">
                    <div>Workspace: {targetProfile?.group || "My Connections"}</div>
                    <div>Database Type: {driverDisplayName(targetSession?.driver)}</div>
                    <div>Name: {targetSession?.name || "-"}</div>
                    <div>Host: {targetProfile?.host || "-"}</div>
                    <div>Port: {targetProfile?.port ?? "-"}</div>
                    <div>Server Version: {targetSession?.server_version || "-"}</div>
                  </div>
                ) : (
                  <div className="struct-info-list">
                    <div>Output Mode: SQL Script File</div>
                    <div>SQL Dialect: {driverDisplayName(fileDialect)}</div>
                    <div>File Path: {filePath || "(not selected)"}</div>
                    <div>Encoding: UTF-8</div>
                  </div>
                )}
              </div>
            </div>
          </>
        ) : null}

        {step === "objects" ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <input
                className="input"
                style={{ width: 220 }}
                placeholder="Filter objects..."
                value={objectSearch}
                onChange={(e) => setObjectSearch(e.target.value)}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => setSelectedObjects(new Set(sourceObjects.map(objectKey)))}
              >
                Select All
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => setSelectedObjects(new Set())}
              >
                Deselect All
              </button>
              <button
                type="button"
                className={`btn sm${showMasking ? " primary" : ""}`}
                onClick={() => setShowMasking((v) => !v)}
              >
                Data Masking ({maskingRules.length})
              </button>
              <div style={{ flex: 1 }} />
              <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5 }}>
                Batch:
                <input
                  type="number"
                  min={1}
                  max={10000}
                  className="input"
                  style={{ width: 68, height: 24, fontSize: 11.5 }}
                  value={batchSize}
                  onChange={(e) => setBatchSize(Math.max(1, Number(e.target.value) || 1))}
                />
              </label>
              <span className="muted" style={{ fontSize: 11.5 }}>
                {totalSelectedCount} selected
              </span>
            </div>

            {loadingObjects ? (
              <div className="empty-panel" style={{ minHeight: 160 }}>
                <span className="spinner" /> Loading source database objects…
              </div>
            ) : (
              <div className="transfer-obj-list">
                {groupedObjects.length === 0 ? (
                  <div className="muted" style={{ padding: 14, textAlign: "center" }}>
                    No objects found.
                  </div>
                ) : (
                  groupedObjects.map((group) => {
                    const allChecked = group.items.every((obj) =>
                      selectedObjects.has(objectKey(obj)),
                    );
                    return (
                      <div key={group.kind} style={{ marginBottom: 8 }}>
                        <label
                          className="check-row"
                          style={{
                            padding: "5px 8px",
                            background: "var(--panel-2)",
                            borderRadius: 4,
                            fontWeight: 600,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={allChecked}
                            onChange={() => {
                              setSelectedObjects((prev) => {
                                const next = new Set(prev);
                                for (const obj of group.items) {
                                  const k = objectKey(obj);
                                  if (allChecked) next.delete(k);
                                  else next.add(k);
                                }
                                return next;
                              });
                            }}
                          />
                          <span>
                            {group.label} ({group.items.length})
                          </span>
                        </label>
                        <div className="transfer-obj-grid">
                          {group.items.map((obj) => {
                            const k = objectKey(obj);
                            return (
                              <label key={k} className="check-row transfer-obj-item">
                                <input
                                  type="checkbox"
                                  checked={selectedObjects.has(k)}
                                  onChange={() => {
                                    setSelectedObjects((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(k)) next.delete(k);
                                      else next.add(k);
                                      return next;
                                    });
                                  }}
                                />
                                <span className="mono truncate" title={obj.name}>
                                  {obj.name}
                                </span>
                                {typeof obj.rows === "number" ? (
                                  <span className="muted" style={{ fontSize: 10.5, marginLeft: "auto" }}>
                                    {obj.rows.toLocaleString()}
                                  </span>
                                ) : null}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {showMasking ? (
              <div className="section">
                <div className="section-title">Data masking (optional)</div>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="mask-table">Table</label>
                    <input
                      id="mask-table"
                      value={maskTable}
                      placeholder="customers"
                      onChange={(e) => setMaskTable(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="mask-column">Column</label>
                    <input
                      id="mask-column"
                      value={maskColumn}
                      placeholder="email"
                      onChange={(e) => setMaskColumn(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="mask-method">Method</label>
                    <select
                      id="mask-method"
                      value={maskMethod}
                      onChange={(e) => setMaskMethod(e.target.value as MaskMethod)}
                    >
                      <option value="substitute">Substitute</option>
                      <option value="hash">Hash (SHA-256)</option>
                      <option value="nullify">Nullify</option>
                      <option value="shuffle">Shuffle</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="mask-parameter">Parameter</label>
                    <input
                      id="mask-parameter"
                      value={maskParameter}
                      placeholder="e.g. ******"
                      onChange={(e) => setMaskParameter(e.target.value)}
                    />
                  </div>
                  <div className="field full">
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!maskTable.trim() || !maskColumn.trim()}
                      onClick={() => {
                        if (!maskTable.trim() || !maskColumn.trim()) return;
                        setMaskingRules((prev) => [
                          ...prev,
                          {
                            table: maskTable.trim(),
                            column: maskColumn.trim(),
                            method: maskMethod,
                            parameter: maskParameter.trim() || undefined,
                          },
                        ]);
                        setMaskColumn("");
                        setMaskParameter("");
                      }}
                    >
                      Add Rule
                    </button>
                  </div>
                </div>
                {maskingRules.map((rule, idx) => (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      fontSize: 12,
                      padding: "4px 8px",
                      border: "1px solid var(--border-soft)",
                      borderRadius: 4,
                      marginTop: 4,
                    }}
                  >
                    <span className="mono" style={{ flex: 1 }}>
                      {rule.table}.{rule.column} → {rule.method}
                      {rule.parameter ? ` (${rule.parameter})` : ""}
                    </span>
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() =>
                        setMaskingRules((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}

        {step === "summary" && summary ? (
          <>
            <Notice kind="ok">
              {summary.output_path
                ? `Saved ${summary.rows.toLocaleString()} rows across ${summary.tables} table(s) to ${summary.output_path}.`
                : `Copied ${summary.rows.toLocaleString()} rows across ${summary.tables} table(s) in ${summary.duration_ms} ms.`}
            </Notice>
            <div className="plan-stats">
              <Stat value={summary.tables} label="Tables" />
              <Stat value={summary.rows.toLocaleString()} label="Rows" />
              <Stat value={`${summary.duration_ms} ms`} label="Duration" />
              {typeof summary.bytes === "number" ? (
                <Stat value={`${(summary.bytes / 1024).toFixed(1)} KB`} label="File Size" />
              ) : null}
            </div>
            {summary.warnings.length > 0 ? (
              <Notice kind="warn">
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {summary.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </Notice>
            ) : null}
          </>
        ) : null}
      </div>

      {optionsOpen ? (
        <Modal
          title="Data Transfer Options"
          wide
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
                  setOptions(optDraft);
                  setCreateTables(createTablesDraft);
                  setIncludeData(includeDataDraft);
                  setDropExisting(dropExistingDraft);
                  setTruncate(truncateDraft);
                  setOptionsOpen(false);
                }}
              >
                OK
              </button>
            </>
          }
        >
          <div className="transfer-options-grid">
            <div className="struct-options-tree">
              <div className="section-title" style={{ color: "var(--accent)", margin: 0 }}>
                Table Options
              </div>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={createTablesDraft}
                  onChange={(e) => setCreateTablesDraft(e.target.checked)}
                />
                <span>Create tables</span>
              </label>
              <div className="struct-options-children">
                {(
                  [
                    ["include_indexes", "Include indexes"],
                    ["include_foreign_keys", "Include foreign key constraints"],
                    ["include_checks", "Include checks"],
                    ["include_engine", "Include engine/table type"],
                    ["include_charset", "Include character set"],
                    ["include_auto_increment", "Include auto increment"],
                    ["include_other_table_options", "Include other table options"],
                    ["include_triggers", "Include triggers"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="check-row">
                    <input
                      type="checkbox"
                      disabled={!createTablesDraft}
                      checked={optDraft[key]}
                      onChange={(e) =>
                        setOptDraft((p) => ({ ...p, [key]: e.target.checked }))
                      }
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>

              <label className="check-row">
                <input
                  type="checkbox"
                  checked={optDraft.convert_object_name !== "none"}
                  onChange={(e) =>
                    setOptDraft((p) => ({
                      ...p,
                      convert_object_name: e.target.checked ? "lower" : "none",
                    }))
                  }
                />
                <span>Convert object name to</span>
              </label>
              <div className="struct-options-children">
                <label className="check-row">
                  <input
                    type="radio"
                    name="dt-case"
                    disabled={optDraft.convert_object_name === "none"}
                    checked={optDraft.convert_object_name === "lower"}
                    onChange={() =>
                      setOptDraft((p) => ({ ...p, convert_object_name: "lower" }))
                    }
                  />
                  <span>Lower case</span>
                </label>
                <label className="check-row">
                  <input
                    type="radio"
                    name="dt-case"
                    disabled={optDraft.convert_object_name === "none"}
                    checked={optDraft.convert_object_name === "upper"}
                    onChange={() =>
                      setOptDraft((p) => ({ ...p, convert_object_name: "upper" }))
                    }
                  />
                  <span>Upper case</span>
                </label>
              </div>
            </div>

            <div className="struct-options-tree">
              <div className="section-title" style={{ color: "var(--accent)", margin: 0 }}>
                Record Options
              </div>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={includeDataDraft}
                  onChange={(e) => setIncludeDataDraft(e.target.checked)}
                />
                <span>Create records</span>
              </label>
              <div className="struct-options-children">
                {(
                  [
                    ["lock_target_tables", "Lock target tables"],
                    ["use_transaction", "Use transaction"],
                    ["use_complete_insert", "Use complete insert statements"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="check-row">
                    <input
                      type="checkbox"
                      disabled={!includeDataDraft}
                      checked={optDraft[key]}
                      onChange={(e) =>
                        setOptDraft((p) => ({ ...p, [key]: e.target.checked }))
                      }
                    />
                    <span>{label}</span>
                  </label>
                ))}
                <label className="check-row">
                  <input
                    type="checkbox"
                    disabled={!includeDataDraft}
                    checked={optDraft.use_extended_insert}
                    onChange={(e) =>
                      setOptDraft((p) => ({ ...p, use_extended_insert: e.target.checked }))
                    }
                  />
                  <span>Use extended insert statements</span>
                </label>
                <div className="struct-options-children">
                  <div className="check-row">
                    <span>Maximum Statement Size:</span>
                    <input
                      type="number"
                      min={16}
                      max={16384}
                      className="input"
                      style={{ width: 68, height: 24, fontSize: 12 }}
                      disabled={!includeDataDraft || !optDraft.use_extended_insert}
                      value={optDraft.max_statement_size_kb}
                      onChange={(e) =>
                        setOptDraft((p) => ({
                          ...p,
                          max_statement_size_kb: Math.max(16, Number(e.target.value) || 512),
                        }))
                      }
                    />
                    <span>KB</span>
                  </div>
                </div>
                {(
                  [
                    ["use_delayed_insert", "Use delayed insert statements"],
                    ["use_ignore_insert", "Use ignore insert statements"],
                    ["use_replace_insert", "Use replace insert statements"],
                    ["use_hex_blob", "Use hexadecimal format for BLOB"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="check-row">
                    <input
                      type="checkbox"
                      disabled={!includeDataDraft}
                      checked={optDraft[key]}
                      onChange={(e) =>
                        setOptDraft((p) => ({ ...p, [key]: e.target.checked }))
                      }
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>

              <div className="section-title" style={{ color: "var(--accent)", margin: "8px 0 0" }}>
                Other Options
              </div>
              {(
                [
                  ["continue_on_error", "Continue on error"],
                  ["lock_source_tables", "Lock source tables"],
                  ["create_target_database", "Create target database if not exist"],
                  ["use_show_create_table", "Use DDL from SHOW CREATE TABLE"],
                  ["include_definers", "Include definers"],
                  ["use_single_transaction", "Use single transaction"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="check-row">
                  <input
                    type="checkbox"
                    checked={optDraft[key]}
                    onChange={(e) =>
                      setOptDraft((p) => ({ ...p, [key]: e.target.checked }))
                    }
                  />
                  <span>{label}</span>
                </label>
              ))}
              <label className="check-row">
                <input
                  type="checkbox"
                  disabled={!createTablesDraft}
                  checked={dropExistingDraft}
                  onChange={(e) => setDropExistingDraft(e.target.checked)}
                />
                <span>Drop target objects before create</span>
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  disabled={dropExistingDraft}
                  checked={truncateDraft}
                  onChange={(e) => setTruncateDraft(e.target.checked)}
                />
                <span>Empty target tables before creating records</span>
              </label>
            </div>
          </div>
        </Modal>
      ) : null}

      {saveProfileOpen ? (
        <Modal
          title="Save Data Transfer Profile"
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
            <label htmlFor="dt-profile-name">Profile Name</label>
            <input
              id="dt-profile-name"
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
          title="Load Data Transfer Profile"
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
              No saved data transfer profiles yet.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {savedProfiles.map((prof) => (
                <div key={prof.id} className="struct-profile-row">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>{prof.name}</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      {prof.sourceConnectionName}.{prof.sourceDatabase} →{" "}
                      {prof.targetMode === "connection"
                        ? `${prof.targetConnectionName}.${prof.targetDatabase}`
                        : prof.filePath}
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
                    onClick={() => setSavedProfiles(deleteTransferProfile(prof.id))}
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
