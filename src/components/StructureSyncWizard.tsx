import { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import type {
  ConnectionInfo,
  ObjectKind,
  Profile,
  StructureCaseSensitivity,
  StructureCompareOptions,
  StructureDiffItem,
  StructureOperation,
  StructurePlan,
} from "../types";
import {
  DEFAULT_STRUCTURE_COMPARE_OPTIONS,
  deleteStructureSyncProfile,
  diffDdlLines,
  loadStructureSyncProfiles,
  saveStructureSyncProfile,
  type StructureSyncProfile,
} from "../lib/structureSyncProfiles";
import {
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconDatabase,
  IconSync,
  IconTrash,
} from "./Icons";
import { useTarget } from "./Target";
import { Modal, Notice, Stat } from "./ui";
import { isSameServerAndDatabase } from "../lib/endpointSafety";

type Notify = (kind: "success" | "error" | "info", message: string) => void;
type WizardStep = "setup" | "results" | "deploy";
type GroupMode = "operation" | "object_type";
type DetailTab = "ddl" | "script";

function driverDisplayName(driver: string | undefined): string {
  if (!driver) return "-";
  if (driver === "mysql") return "MySQL / MariaDB";
  if (driver === "postgres") return "PostgreSQL";
  if (driver === "sqlite") return "SQLite";
  return driver;
}

function objectKindLabel(kind: ObjectKind): string {
  switch (kind) {
    case "table":
      return "Tables";
    case "view":
      return "Views";
    case "materialized_view":
      return "Materialized Views";
    case "function":
      return "Functions";
    case "procedure":
      return "Procedures";
    case "trigger":
      return "Triggers";
    case "sequence":
      return "Sequences";
  }
}

export function StructureSyncWizard({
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
  const [tablesFilter, setTablesFilter] = useState("");
  const [dropExtraColumns, setDropExtraColumns] = useState(false);
  const [dropExtraTables, setDropExtraTables] = useState(false);
  const [options, setOptions] = useState<StructureCompareOptions>(() => ({
    ...DEFAULT_STRUCTURE_COMPARE_OPTIONS,
  }));

  const [optionsModalOpen, setOptionsModalOpen] = useState(false);
  const [optionsDraft, setOptionsDraft] = useState<StructureCompareOptions>(options);
  const [dropColsDraft, setDropColsDraft] = useState(dropExtraColumns);

  const [savedProfiles, setSavedProfiles] = useState<StructureSyncProfile[]>(() =>
    loadStructureSyncProfiles(),
  );
  const [saveProfileOpen, setSaveProfileOpen] = useState(false);
  const [profileNameDraft, setProfileNameDraft] = useState("");
  const [loadProfileOpen, setLoadProfileOpen] = useState(false);

  const [plan, setPlan] = useState<StructurePlan | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [groupMode, setGroupMode] = useState<GroupMode>("operation");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(
    () => new Set(["modify", "create", "delete", "table", "view", "function", "procedure", "trigger", "sequence"]),
  );
  const [searchText, setSearchText] = useState("");
  const [detailTab, setDetailTab] = useState<DetailTab>("ddl");
  const [scriptScope, setScriptScope] = useState<"focused" | "all">("focused");

  const [comparing, setComparing] = useState(false);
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

  const tableList = useMemo(
    () =>
      tablesFilter
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean),
    [tablesFilter],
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
    setPlan(null);
    setError("");
  }

  function validate(): string | null {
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

  async function runCompare() {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setComparing(true);
    setError("");
    setAppliedMessage("");
    try {
      const result = await api.structurePlan(source.sessionId, target.sessionId, {
        source_database: source.database,
        source_schema: source.schema,
        target_database: target.database,
        target_schema: target.schema,
        tables: tableList,
        drop_extra_columns: dropExtraColumns,
        drop_extra_tables: dropExtraTables,
        options,
      });
      setPlan(result);
      const items = result.items ?? [];
      const initialSelected = new Set<string>();
      let firstFocus: string | null = null;
      for (const item of items) {
        if (item.operation === "create" || item.operation === "modify") {
          if (item.statements.length > 0) {
            initialSelected.add(item.id);
          }
          if (!firstFocus) firstFocus = item.id;
        }
      }
      if (!firstFocus && items.length > 0) firstFocus = items[0].id;
      setSelectedIds(initialSelected);
      setFocusedItemId(firstFocus);
      setStep("results");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setComparing(false);
    }
  }

  const allItems = useMemo(() => plan?.items ?? [], [plan]);

  const filteredItems = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter((item) => {
      const s = (item.source_name ?? "").toLowerCase();
      const t = (item.target_name ?? "").toLowerCase();
      return s.includes(q) || t.includes(q);
    });
  }, [allItems, searchText]);

  const focusedItem: StructureDiffItem | null = useMemo(
    () => allItems.find((item) => item.id === focusedItemId) ?? filteredItems[0] ?? null,
    [allItems, filteredItems, focusedItemId],
  );

  const selectedItems = useMemo(
    () => allItems.filter((item) => selectedIds.has(item.id) && item.statements.length > 0),
    [allItems, selectedIds],
  );

  const selectedStatements = useMemo(
    () => selectedItems.flatMap((item) => item.statements),
    [selectedItems],
  );

  const selectedSummary = useMemo(() => {
    let created = 0;
    let modified = 0;
    let deleted = 0;
    for (const item of selectedItems) {
      if (item.operation === "create") created++;
      else if (item.operation === "modify") modified++;
      else if (item.operation === "delete") deleted++;
    }
    return { created, modified, deleted };
  }, [selectedItems]);

  const diffRows = useMemo(() => {
    if (!focusedItem) return [];
    return diffDdlLines(focusedItem.source_ddl, focusedItem.target_ddl);
  }, [focusedItem]);

  const groups = useMemo(() => {
    if (groupMode === "operation") {
      const defs: Array<{ key: StructureOperation; title: string; symbol: string }> = [
        { key: "modify", title: "Objects to be modified", symbol: "→" },
        { key: "create", title: "Objects to be created", symbol: "+" },
        { key: "delete", title: "Objects to be deleted", symbol: "×" },
        { key: "none", title: "No operation", symbol: "=" },
      ];
      return defs.map((def) => {
        const items = filteredItems.filter((item) => item.operation === def.key);
        const selectable = items.filter((item) => item.operation !== "none" && item.statements.length > 0);
        const selectedCount = selectable.filter((item) => selectedIds.has(item.id)).length;
        return {
          key: def.key,
          title: def.title,
          symbol: def.symbol,
          op: def.key,
          items,
          selectable,
          selectedCount,
        };
      });
    }

    const kindOrder: ObjectKind[] = [
      "table",
      "view",
      "materialized_view",
      "function",
      "procedure",
      "trigger",
      "sequence",
    ];
    return kindOrder
      .map((kind) => {
        const items = filteredItems.filter((item) => item.object_kind === kind);
        const selectable = items.filter((item) => item.operation !== "none" && item.statements.length > 0);
        const selectedCount = selectable.filter((item) => selectedIds.has(item.id)).length;
        return {
          key: kind,
          title: objectKindLabel(kind),
          symbol: "•",
          op: "none" as StructureOperation,
          items,
          selectable,
          selectedCount,
        };
      })
      .filter((g) => g.items.length > 0);
  }, [groupMode, filteredItems, selectedIds]);

  function toggleGroupExpand(key: string) {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleGroupSelection(selectable: StructureDiffItem[]) {
    if (selectable.length === 0) return;
    const allChecked = selectable.every((item) => selectedIds.has(item.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of selectable) {
        if (allChecked) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
  }

  function toggleItemSelection(item: StructureDiffItem) {
    if (item.operation === "none" || item.statements.length === 0) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
  }

  async function runDeployment() {
    if (selectedStatements.length === 0) {
      setError("Select at least one object with deployment statements.");
      return;
    }
    setApplying(true);
    setError("");
    setAppliedMessage("");
    try {
      const res = await api.applyStructurePlan(
        target.sessionId,
        target.database,
        selectedStatements,
        `structure-${Date.now()}`,
      );
      setAppliedMessage(
        `Applied ${res.statements} DDL statement(s) to ${target.database} in ${res.duration_ms} ms.`,
      );
      notify("success", `Structure synchronized (${res.statements} statements).`);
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
        title: "Save Deployment Script",
        defaultPath: `sync_${source.database}_to_${target.database}.sql`,
        filters: [{ name: "SQL Script", extensions: ["sql"] }],
      });
      if (!targetPath) return;
      const bytes = new TextEncoder().encode(content);
      await api.writeBinaryFile(targetPath, Array.from(bytes));
      notify("success", `Saved deployment script to ${targetPath}`);
    } catch (caught) {
      notify("error", errorMessage(caught));
    }
  }

  function submitSaveProfile() {
    const name = profileNameDraft.trim();
    if (!name) return;
    const next = saveStructureSyncProfile({
      name,
      sourceConnectionName: sourceSession?.name ?? "",
      sourceDatabase: source.database,
      sourceSchema: source.schema,
      targetConnectionName: targetSession?.name ?? "",
      targetDatabase: target.database,
      targetSchema: target.schema,
      dropExtraColumns,
      dropExtraTables,
      options,
    });
    setSavedProfiles(next);
    setSaveProfileOpen(false);
    setProfileNameDraft("");
    notify("success", `Saved structure sync profile '${name}'.`);
  }

  function applySavedProfile(prof: StructureSyncProfile) {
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
    setDropExtraColumns(prof.dropExtraColumns);
    setDropExtraTables(prof.dropExtraTables);
    setOptions({ ...DEFAULT_STRUCTURE_COMPARE_OPTIONS, ...prof.options });
    setLoadProfileOpen(false);
    setPlan(null);
    setStep("setup");
    if (!matchedSrc || !matchedTgt) {
      notify(
        "info",
        `Loaded options from '${prof.name}'. Open matching connections (${prof.sourceConnectionName} / ${prof.targetConnectionName}) if needed.`,
      );
    } else {
      notify("success", `Loaded profile '${prof.name}'.`);
    }
  }

  const combinedScriptText =
    selectedStatements.length > 0
      ? selectedStatements.map((s) => (s.trim().endsWith(";") ? s : `${s};`)).join("\n\n")
      : "-- No statements selected.";

  const focusedScriptText =
    focusedItem && focusedItem.statements.length > 0
      ? focusedItem.statements.map((s) => (s.trim().endsWith(";") ? s : `${s};`)).join("\n\n")
      : "-- No statements for selected object.";

  return (
    <Modal
      title="Structure Synchronization"
      wide
      onClose={() => {
        if (!comparing && !applying) onClose();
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
              disabled={comparing || applying}
            >
              Save Profile
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setSavedProfiles(loadStructureSyncProfiles());
                setLoadProfileOpen(true);
              }}
              disabled={comparing || applying}
            >
              Load Profile
            </button>
            {step === "setup" ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setOptionsDraft({ ...options });
                  setDropColsDraft(dropExtraColumns);
                  setOptionsModalOpen(true);
                }}
                disabled={comparing || applying}
              >
                Options
              </button>
            ) : null}
          </div>
          <div className="spacer" />
          {step === "setup" ? (
            <>
              <button type="button" className="btn ghost" onClick={onClose} disabled={comparing}>
                Close
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void runCompare()}
                disabled={comparing || !canProceedSetup}
                title={
                  sameTarget
                    ? "Source and target server and database must be different"
                    : "Compare structures"
                }
              >
                {comparing ? <span className="spinner" /> : <IconSync size={13} />}
                {comparing ? "Comparing…" : "Compare"}
              </button>
            </>
          ) : step === "results" ? (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setStep("setup")}
                disabled={comparing}
              >
                Back
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void runCompare()}
                disabled={comparing || !canProceedSetup}
              >
                {comparing ? <span className="spinner" /> : null}
                Recompare
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  setError("");
                  setAppliedMessage("");
                  setStep("deploy");
                }}
                disabled={comparing || !canProceedSetup || selectedStatements.length === 0}
              >
                Next ({selectedStatements.length})
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setStep("results")}
                disabled={applying}
              >
                Back
              </button>
              <button type="button" className="btn ghost" onClick={onClose} disabled={applying}>
                Close
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void runDeployment()}
                disabled={applying || !canProceedSetup || selectedStatements.length === 0}
              >
                {applying ? <span className="spinner" /> : <IconCheck size={13} />}
                {applying ? "Deploying…" : `Run Deployment (${selectedStatements.length})`}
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
          <span className="struct-db-pill tgt" title="Target database">
            <IconDatabase size={14} />
          </span>
          <div className="struct-banner-side left">
            <strong>{targetSession?.name ?? "Select Target"}</strong>
            <span className="muted">{target.database || "-"}</span>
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
                  <label htmlFor="ss-src-conn">Connection</label>
                  <select
                    id="ss-src-conn"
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
                  <label htmlFor="ss-src-db">Database</label>
                  <select
                    id="ss-src-db"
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
                    <label htmlFor="ss-src-schema">Schema</label>
                    <select
                      id="ss-src-schema"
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
                  <label htmlFor="ss-tgt-conn">Connection</label>
                  <select
                    id="ss-tgt-conn"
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
                  <label htmlFor="ss-tgt-db">Database</label>
                  <select
                    id="ss-tgt-db"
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
                    <label htmlFor="ss-tgt-schema">Schema</label>
                    <select
                      id="ss-tgt-schema"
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

            <div className="field">
              <label htmlFor="ss-tables">Tables filter (optional, comma separated)</label>
              <input
                id="ss-tables"
                className="input"
                placeholder="Leave empty to compare all tables, views, functions, triggers, and sequences."
                value={tablesFilter}
                onChange={(e) => setTablesFilter(e.target.value)}
              />
            </div>
          </>
        ) : null}

        {step === "results" && plan ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <select
                className="select"
                value={groupMode}
                onChange={(e) => setGroupMode(e.target.value as GroupMode)}
                title="Grouping mode"
              >
                <option value="operation">Group by Operation</option>
                <option value="object_type">Group by Object Type</option>
              </select>
              <input
                className="input"
                style={{ width: 220 }}
                placeholder="Filter object name..."
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  const next = new Set<string>();
                  for (const item of allItems) {
                    if (
                      (item.operation === "create" || item.operation === "modify") &&
                      item.statements.length > 0
                    ) {
                      next.add(item.id);
                    }
                  }
                  setSelectedIds(next);
                }}
              >
                Select All Changes
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => setSelectedIds(new Set())}
              >
                Clear Selection
              </button>
              <div style={{ flex: 1 }} />
              <span className="muted" style={{ fontSize: 11.5 }}>
                {selectedItems.length} object(s) · {selectedStatements.length} SQL statement(s) ·{" "}
                {plan.duration_ms} ms
              </span>
            </div>

            <div className="struct-tree-wrap">
              <table className="struct-tree">
                <thead>
                  <tr>
                    <th>Source Object</th>
                    <th style={{ width: 76, textAlign: "center" }}>Operation</th>
                    <th>Target Object</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map((group) => {
                    const isExpanded = expandedGroups.has(group.key);
                    const allGroupSelected =
                      group.selectable.length > 0 &&
                      group.selectedCount === group.selectable.length;
                    return (
                      <GroupRows
                        key={group.key}
                        group={group}
                        isExpanded={isExpanded}
                        allGroupSelected={allGroupSelected}
                        selectedIds={selectedIds}
                        focusedItemId={focusedItem?.id ?? null}
                        onToggleExpand={() => toggleGroupExpand(group.key)}
                        onToggleGroupSelect={() => toggleGroupSelection(group.selectable)}
                        onToggleItem={toggleItemSelection}
                        onFocusItem={(id) => setFocusedItemId(id)}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="struct-diff-pane">
              <div className="struct-diff-tabs">
                <div className="objects-cats">
                  <button
                    type="button"
                    className={`objects-cat-btn${detailTab === "ddl" ? " active" : ""}`}
                    onClick={() => setDetailTab("ddl")}
                  >
                    DDL Comparison
                  </button>
                  <button
                    type="button"
                    className={`objects-cat-btn${detailTab === "script" ? " active" : ""}`}
                    onClick={() => setDetailTab("script")}
                  >
                    Deployment Script
                  </button>
                </div>
                {focusedItem ? (
                  <span className="muted" style={{ fontSize: 11.5 }}>
                    {focusedItem.object_kind.toUpperCase()}:{" "}
                    <strong>{focusedItem.source_name || focusedItem.target_name}</strong>
                  </span>
                ) : null}
                <div style={{ flex: 1 }} />
                {detailTab === "script" ? (
                  <div style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                    <select
                      className="select"
                      style={{ height: 24, fontSize: 11 }}
                      value={scriptScope}
                      onChange={(e) => setScriptScope(e.target.value as "focused" | "all")}
                    >
                      <option value="focused">Selected Object SQL</option>
                      <option value="all">Full Selected Script ({selectedStatements.length})</option>
                    </select>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        const text =
                          scriptScope === "focused" ? focusedScriptText : combinedScriptText;
                        void navigator.clipboard.writeText(text);
                        notify("info", "Copied deployment SQL to clipboard.");
                      }}
                    >
                      Copy SQL
                    </button>
                  </div>
                ) : null}
              </div>

              {detailTab === "ddl" ? (
                focusedItem ? (
                  <div className="struct-diff-scroll">
                    <table className="struct-diff-table">
                      <thead>
                        <tr>
                          <th style={{ width: 38 }}>#</th>
                          <th>Source DDL</th>
                          <th style={{ width: 38 }}>#</th>
                          <th>Target DDL</th>
                        </tr>
                      </thead>
                      <tbody>
                        {diffRows.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="muted" style={{ padding: 12, textAlign: "center" }}>
                              No DDL available for this object.
                            </td>
                          </tr>
                        ) : (
                          diffRows.map((row, idx) => (
                            <tr
                              key={idx}
                              className={
                                row.status === "added"
                                  ? "diff-line-add"
                                  : row.status === "removed"
                                    ? "diff-line-del"
                                    : row.status === "changed"
                                      ? "diff-line-chg"
                                      : undefined
                              }
                            >
                              <td className="diff-ln">{row.leftLine ?? ""}</td>
                              <td className="diff-code">{row.leftText}</td>
                              <td className="diff-ln">{row.rightLine ?? ""}</td>
                              <td className="diff-code">{row.rightText}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="muted" style={{ padding: 14 }}>
                    Select an object above to inspect its DDL comparison.
                  </div>
                )
              ) : (
                <div style={{ padding: 8 }}>
                  {focusedItem && focusedItem.warnings.length > 0 ? (
                    <Notice kind="warn">{focusedItem.warnings.join(" · ")}</Notice>
                  ) : null}
                  <pre className="plan-box" style={{ maxHeight: 210, marginTop: 6 }}>
                    {scriptScope === "focused" ? focusedScriptText : combinedScriptText}
                  </pre>
                </div>
              )}
            </div>
          </>
        ) : null}

        {step === "deploy" ? (
          <>
            <div className="plan-stats">
              <Stat value={selectedSummary.created} label="To Create" />
              <Stat value={selectedSummary.modified} label="To Modify" />
              <Stat value={selectedSummary.deleted} label="To Delete" />
              <Stat value={selectedStatements.length} label="Statements" />
            </div>

            {selectedSummary.deleted > 0 ? (
              <Notice kind="warn">
                {selectedSummary.deleted} object(s) marked for deletion (DROP). Review the
                deployment script carefully before running.
              </Notice>
            ) : null}

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                Deployment Script ({selectedStatements.length} statements)
              </span>
              <div style={{ flex: 1 }} />
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  void navigator.clipboard.writeText(combinedScriptText);
                  notify("info", "Copied deployment script to clipboard.");
                }}
              >
                Copy Script
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => void saveScriptToFile(combinedScriptText)}
              >
                Save .sql
              </button>
            </div>
            <pre className="plan-box" style={{ maxHeight: 320 }}>
              {combinedScriptText}
            </pre>
          </>
        ) : null}
      </div>

      {optionsModalOpen ? (
        <Modal
          title="Compare Options"
          onClose={() => setOptionsModalOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setOptionsModalOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  setOptions(optionsDraft);
                  setDropExtraColumns(dropColsDraft);
                  setOptionsModalOpen(false);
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
                checked={optionsDraft.compare_tables}
                onChange={(e) =>
                  setOptionsDraft((p) => ({ ...p, compare_tables: e.target.checked }))
                }
              />
              <span>Compare tables</span>
            </label>
            <div className="struct-options-children">
              {(
                [
                  ["compare_primary_keys", "Compare primary keys"],
                  ["compare_foreign_keys", "Compare foreign keys"],
                  ["compare_checks", "Compare checks"],
                  ["compare_charset", "Compare character set"],
                  ["compare_auto_increment", "Compare auto increment value"],
                  ["compare_partitions", "Compare partitions"],
                  ["compare_table_options", "Compare table options"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="check-row">
                  <input
                    type="checkbox"
                    disabled={!optionsDraft.compare_tables}
                    checked={optionsDraft[key]}
                    onChange={(e) =>
                      setOptionsDraft((p) => ({ ...p, [key]: e.target.checked }))
                    }
                  />
                  <span>{label}</span>
                </label>
              ))}
              <label className="check-row">
                <input
                  type="checkbox"
                  disabled={!optionsDraft.compare_tables}
                  checked={dropColsDraft}
                  onChange={(e) => setDropColsDraft(e.target.checked)}
                />
                <span>Drop columns missing from source</span>
              </label>
            </div>

            {(
              [
                ["compare_views", "Compare views"],
                ["compare_functions", "Compare functions & procedures"],
                ["compare_indexes", "Compare indexes"],
                ["compare_sequences", "Compare sequences"],
                ["compare_triggers", "Compare triggers"],
                ["compare_events", "Compare events"],
                ["compare_owners", "Compare owners"],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="check-row">
                <input
                  type="checkbox"
                  checked={optionsDraft[key]}
                  onChange={(e) =>
                    setOptionsDraft((p) => ({ ...p, [key]: e.target.checked }))
                  }
                />
                <span>{label}</span>
              </label>
            ))}

            <div className="field" style={{ marginTop: 8 }}>
              <label htmlFor="ss-case-sens">Identifier Case Sensitivity</label>
              <select
                id="ss-case-sens"
                className="select"
                value={optionsDraft.case_sensitivity}
                onChange={(e) =>
                  setOptionsDraft((p) => ({
                    ...p,
                    case_sensitivity: e.target.value as StructureCaseSensitivity,
                  }))
                }
              >
                <option value="default">Default</option>
                <option value="case_sensitive">Case Sensitive</option>
                <option value="case_insensitive">Case Insensitive</option>
              </select>
            </div>
          </div>
        </Modal>
      ) : null}

      {saveProfileOpen ? (
        <Modal
          title="Save Structure Sync Profile"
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
            <label htmlFor="ss-profile-name">Profile Name</label>
            <input
              id="ss-profile-name"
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
          title="Load Structure Sync Profile"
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
              No saved structure sync profiles yet.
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
                    onClick={() => setSavedProfiles(deleteStructureSyncProfile(prof.id))}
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

function GroupRows({
  group,
  isExpanded,
  allGroupSelected,
  selectedIds,
  focusedItemId,
  onToggleExpand,
  onToggleGroupSelect,
  onToggleItem,
  onFocusItem,
}: {
  group: {
    key: string;
    title: string;
    symbol: string;
    op: StructureOperation;
    items: StructureDiffItem[];
    selectable: StructureDiffItem[];
    selectedCount: number;
  };
  isExpanded: boolean;
  allGroupSelected: boolean;
  selectedIds: Set<string>;
  focusedItemId: string | null;
  onToggleExpand: () => void;
  onToggleGroupSelect: () => void;
  onToggleItem: (item: StructureDiffItem) => void;
  onFocusItem: (id: string) => void;
}) {
  return (
    <>
      <tr className="struct-group-row">
        <td>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="mini-icon"
              onClick={onToggleExpand}
              title={isExpanded ? "Collapse group" : "Expand group"}
            >
              {isExpanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            </button>
            <input
              type="checkbox"
              disabled={group.selectable.length === 0}
              checked={allGroupSelected}
              onChange={onToggleGroupSelect}
            />
            <span className={`struct-op-sym struct-op-${group.op}`}>{group.symbol}</span>
            <span style={{ fontWeight: 600 }} onClick={onToggleExpand}>
              {group.title}{" "}
              <span className="muted" style={{ fontWeight: 400 }}>
                {group.op === "none" && group.selectable.length === 0
                  ? `(${group.items.length} objects)`
                  : `(${group.selectedCount} of ${group.items.length} selected)`}
              </span>
            </span>
          </div>
        </td>
        <td style={{ textAlign: "center" }}>
          <span className={`struct-op-sym struct-op-${group.op}`}>{group.symbol}</span>
        </td>
        <td />
      </tr>
      {isExpanded
        ? group.items.map((item) => {
            const isSelectable = item.operation !== "none" && item.statements.length > 0;
            const checked = selectedIds.has(item.id);
            const focused = focusedItemId === item.id;
            const opSymbol =
              item.operation === "modify"
                ? "→"
                : item.operation === "create"
                  ? "+"
                  : item.operation === "delete"
                    ? "×"
                    : "=";
            return (
              <tr
                key={item.id}
                className={`struct-item-row${focused ? " focused" : ""}`}
                onClick={() => onFocusItem(item.id)}
              >
                <td style={{ paddingLeft: 38 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      disabled={!isSelectable}
                      checked={checked}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => onToggleItem(item)}
                    />
                    <span className="badge" style={{ fontSize: 9.5 }}>
                      {item.object_kind}
                    </span>
                    <span className="mono">{item.source_name ?? "-"}</span>
                  </div>
                </td>
                <td style={{ textAlign: "center" }}>
                  <span className={`struct-op-sym struct-op-${item.operation}`}>{opSymbol}</span>
                </td>
                <td>
                  <span className="mono">{item.target_name ?? "-"}</span>
                </td>
              </tr>
            );
          })
        : null}
    </>
  );
}
