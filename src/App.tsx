import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, errorMessage } from "./api";
import type {
  ConnectionInfo,
  ExportFormat,
  OperationProgress,
  Profile,
} from "./types";
import { ConnectionDialog } from "./components/ConnectionDialog";
import { ExportWizard } from "./components/ExportWizard";
import { ImportWizard } from "./components/ImportWizard";
import {
  IconDatabase,
  IconDiagram,
  IconExport,
  IconExternal,
  IconHeart,
  IconImport,
  IconMenu,
  IconMoon,
  IconPlus,
  IconServer,
  IconSidebar,
  IconSun,
  IconSync,
  IconTerminal,
  IconTransfer,
  IconX,
} from "./components/Icons";
import {
  deleteQueriesForProfile,
  deleteSavedQuery,
  loadSavedQueries,
  pasteQueriesToProfile,
  type QueryClipboard,
  type SavedQuery,
} from "./lib/savedQueries";
import { LogoMark } from "./components/LogoMark";
import { ModelTab } from "./components/ModelTab";
import { ObjectsTab, type ObjectCategory } from "./components/ObjectsTab";
import { Sidebar, tableKey } from "./components/Sidebar";
import { SqlTab } from "./components/SqlTab";
import { StructureSyncWizard } from "./components/StructureSyncWizard";
import { SyncWizard } from "./components/SyncWizard";
import { TableTab } from "./components/TableTab";
import { TransferWizard } from "./components/TransferWizard";
import {
  ConfirmDialog,
  Modal,
  Notice,
  ProgressBar,
  Spinner,
  ToastStack,
  type ToastItem,
  type ToastKind,
} from "./components/ui";

const DONATE_LINKS = {
  github: "https://github.com/sponsors/omysurya",
  saweria: "https://saweria.co/omysurya",
} as const;

type QueryTab = {
  kind: "query";
  id: string;
  title: string;
  queryLabel: string;
  dirty?: boolean;
  sessionId: string;
  database: string;
  initialSql?: string;
  savedQueryId?: string;
  savedQueryName?: string;
};

type TableTabDef = {
  kind: "table";
  id: string;
  title: string;
  sessionId: string;
  database: string;
  schema: string;
  table: string;
  mode?: "table" | "design" | "edit";
  hasFilter?: boolean;
  designRequestToken?: number;
};

type ObjectsTabDef = {
  kind: "objects";
  id: string;
  title: string;
  sessionId: string;
  database: string;
  schema: string;
  category: ObjectCategory;
};

type ModelTabDef = {
  kind: "model";
  id: string;
  title: string;
  sessionId?: string;
  database?: string;
  schema?: string;
  autoReverse?: boolean;
};

type Tab = QueryTab | TableTabDef | ObjectsTabDef | ModelTabDef;

type DialogState =
  | { kind: "connection"; profile: Profile | null }
  | {
      kind: "import" | "export";
      sessionId: string;
      database: string;
      schema: string;
      table?: string;
      initialFormat?: ExportFormat;
      initialStructureOnly?: boolean;
    }
  | {
      kind: "transfer" | "structure" | "data";
      sessionId?: string;
      database?: string;
      schema?: string;
    }
  | { kind: "donate" }
  | null;

let idCounter = 0;
const nextId = (prefix: string) => `${prefix}-${++idCounter}-${Date.now()}`;

function formatDbLabel(database: string): string {
  const trimmed = database.trim();
  if (!trimmed) return "default";
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return trimmed.split(/[\\/]/).pop() || trimmed;
  }
  return trimmed;
}

function formatTabTitle(
  connectionName: string,
  database: string,
  itemName: string,
): string {
  return `${connectionName}.${formatDbLabel(database)}.${itemName}`;
}

export default function App() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [sessions, setSessions] = useState<ConnectionInfo[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [latestProgress, setLatestProgress] = useState<OperationProgress | null>(
    null,
  );
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [creatingDemo, setCreatingDemo] = useState(false);
  const [tableRefresh, setTableRefresh] = useState(0);
  const [savedQueries, setSavedQueries] = useState<SavedQuery[]>(() =>
    loadSavedQueries(),
  );
  const [queryClipboard, setQueryClipboard] = useState<QueryClipboard | null>(
    null,
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("navicow.sidebarWidth"));
      return Number.isFinite(saved) && saved >= 190 && saved <= 640 ? saved : 292;
    } catch {
      return 292;
    }
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("navicow.sidebarCollapsed") === "1";
    } catch {
      return false;
    }
  });
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("navicow.sidebarCollapsed", next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [deleteProfileTarget, setDeleteProfileTarget] = useState<Profile | null>(null);
  const [deleteProfileBusy, setDeleteProfileBusy] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    try {
      const saved = window.localStorage.getItem("navicow.theme");
      return saved === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  });
  const toastCounter = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem("navicow.theme", theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const notify = useCallback((kind: ToastKind, message: string) => {
    const id = ++toastCounter.current;
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
    }, 6000);
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    void (async () => {
      try {
        const [loadedProfiles, loadedSessions] = await Promise.all([
          api.listProfiles(),
          api.listSessions(),
        ]);
        setProfiles(loadedProfiles);
        setSessions(loadedSessions);
      } catch (caught) {
        notify("error", `Could not load workspace: ${errorMessage(caught)}`);
      }
    })();
  }, [notify]);

  useEffect(() => {
    if (!isTauri()) return;
    const promise = listen<OperationProgress>("navicow-progress", (event) => {
      setLatestProgress(event.payload);
    });
    return () => {
      void promise.then((unlisten) => unlisten());
    };
  }, []);

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const activeSession =
    sessions.find((session) => session.session_id === activeTab?.sessionId) ?? null;

  useEffect(() => {
    let nextTitle = "Navicow";
    if (activeTab) {
      const sess = sessions.find((s) => s.session_id === activeTab.sessionId);
      if (activeTab.kind === "table" && sess) {
        nextTitle = `Navicow - ${sess.name}.${formatDbLabel(activeTab.database)}.${activeTab.table}`;
      } else if (activeTab.kind === "query" && sess) {
        nextTitle = `Navicow - ${sess.name}.${formatDbLabel(activeTab.database)}.${activeTab.queryLabel}`;
      } else if (activeTab.kind === "objects" && sess) {
        const catTitle =
          activeTab.category.charAt(0).toUpperCase() + activeTab.category.slice(1) + (activeTab.category === "all" ? "" : "s");
        nextTitle = `Navicow - ${sess.name}.${formatDbLabel(activeTab.database)}.${catTitle}`;
      } else if (activeTab.kind === "model") {
        nextTitle = sess
          ? `Navicow - ${sess.name}.${formatDbLabel(activeTab.database || sess.current_database)}.Model`
          : "Navicow - Model";
      }
    } else if (sessions[0]) {
      nextTitle = `Navicow - ${sessions[0].name}.${formatDbLabel(sessions[0].current_database)}`;
    }
    document.title = nextTitle;
    if (isTauri()) {
      void getCurrentWindow()
        .setTitle(nextTitle)
        .catch(() => {});
    }
  }, [activeTab, sessions]);

  function startSidebarResize(event: React.MouseEvent) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    setResizingSidebar(true);
    let latestWidth = startWidth;

    const onMove = (moveEvent: MouseEvent) => {
      latestWidth = Math.max(190, Math.min(640, startWidth + (moveEvent.clientX - startX)));
      setSidebarWidth(latestWidth);
    };
    const onUp = () => {
      setResizingSidebar(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      try {
        window.localStorage.setItem("navicow.sidebarWidth", String(latestWidth));
      } catch {
        // ignore storage errors
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "t") {
        if (sessions.length === 0) return;
        event.preventDefault();
        const session = activeSession ?? sessions[0];
        if (session) {
          const id = nextId("query");
          const database = session.current_database;
          setTabs((prev) => {
            const label = `Query ${prev.filter((t) => t.kind === "query").length + 1}`;
            return [
              ...prev,
              {
                kind: "query",
                id,
                title: formatTabTitle(session.name, database, label),
                queryLabel: label,
                sessionId: session.session_id,
                database,
              },
            ];
          });
          setActiveTabId(id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sessions, activeSession, toggleSidebar]);
  const sidebarSessionId = activeTab?.sessionId ?? null;
  const activeTableKey =
    activeTab && activeTab.kind === "table"
      ? tableKey(
          activeTab.sessionId,
          activeTab.database,
          activeTab.schema,
          activeTab.table,
        )
      : null;

  function openQuery(
    session: ConnectionInfo,
    database: string,
    initialSql?: string,
    customName?: string,
  ) {
    const id = nextId("query");
    const db = database || session.current_database;
    setTabs((prev) => {
      const label =
        customName?.trim() ||
        `Query ${prev.filter((t) => t.kind === "query").length + 1}`;
      const tab: QueryTab = {
        kind: "query",
        id,
        title: formatTabTitle(session.name, db, label),
        queryLabel: label,
        sessionId: session.session_id,
        database: db,
        initialSql,
      };
      return [...prev, tab];
    });
    setActiveTabId(id);
  }

  function openSavedQuery(session: ConnectionInfo, query: SavedQuery) {
    const existing = tabs.find(
      (tab) =>
        tab.kind === "query" &&
        tab.sessionId === session.session_id &&
        tab.savedQueryId === query.id,
    );
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const id = nextId("query");
    const db = query.database || session.current_database;
    const tab: QueryTab = {
      kind: "query",
      id,
      title: formatTabTitle(session.name, db, query.name),
      queryLabel: query.name,
      sessionId: session.session_id,
      database: db,
      initialSql: query.sql,
      savedQueryId: query.id,
      savedQueryName: query.name,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(id);
  }

  function openTable(
    session: ConnectionInfo,
    database: string,
    schema: string,
    table: string,
    designMode = false,
  ) {
    const key = tableKey(session.session_id, database, schema, table);
    const existing = tabs.find(
      (tab) =>
        tab.kind === "table" &&
        tableKey(tab.sessionId, tab.database, tab.schema, tab.table) === key,
    );
    if (existing && existing.kind === "table") {
      if (designMode) {
        setTabs((prev) =>
          prev.map((tab) =>
            tab.id === existing.id && tab.kind === "table"
              ? { ...tab, designRequestToken: Date.now() }
              : tab,
          ),
        );
      }
      setActiveTabId(existing.id);
      return;
    }
    const id = nextId("table");
    const tab: TableTabDef = {
      kind: "table",
      id,
      title: formatTabTitle(session.name, database, table),
      sessionId: session.session_id,
      database,
      schema,
      table,
      mode: designMode ? "design" : "table",
      designRequestToken: designMode ? Date.now() : undefined,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(id);
  }

  function openObjects(
    session: ConnectionInfo,
    database: string,
    schema: string,
    category: ObjectCategory,
  ) {
    const existing = tabs.find(
      (tab) =>
        tab.kind === "objects" &&
        tab.sessionId === session.session_id &&
        tab.database === database &&
        tab.schema === schema,
    );
    if (existing && existing.kind === "objects") {
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === existing.id && tab.kind === "objects"
            ? { ...tab, category }
            : tab,
        ),
      );
      setActiveTabId(existing.id);
      return;
    }
    const id = nextId("objects");
    const tab: ObjectsTabDef = {
      kind: "objects",
      id,
      title: formatTabTitle(session.name, database, "Objects"),
      sessionId: session.session_id,
      database,
      schema,
      category,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(id);
  }

  function openModelFor(
    session?: ConnectionInfo,
    database?: string,
    schema?: string,
    autoReverse = true,
  ) {
    const targetSession = session ?? activeSession ?? sessions[0];
    const activeMatchingDb =
      activeTab && activeTab.sessionId === targetSession?.session_id
        ? activeTab.database
        : undefined;
    const activeMatchingSchema =
      activeTab &&
      activeTab.sessionId === targetSession?.session_id &&
      (activeTab.kind === "table" || activeTab.kind === "objects")
        ? activeTab.schema
        : undefined;
    const targetDb =
      database ||
      activeMatchingDb ||
      (targetSession ? pickInitialDatabase(targetSession) : "");
    const targetSchema = schema || activeMatchingSchema;

    const id = nextId("model");
    const tab: ModelTabDef = {
      kind: "model",
      id,
      title: targetSession
        ? formatTabTitle(targetSession.name, targetDb, "Model")
        : "ER Model",
      sessionId: targetSession?.session_id,
      database: targetDb,
      schema: targetSchema,
      autoReverse,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(id);
  }

  function openModel() {
    openModelFor(activeSession ?? sessions[0], undefined, undefined, true);
  }

  function closeTab(id: string) {
    setTabs((prev) => {
      const index = prev.findIndex((tab) => tab.id === id);
      const next = prev.filter((tab) => tab.id !== id);
      if (activeTabId === id) {
        const fallback = next[Math.max(0, index - 1)] ?? next[0] ?? null;
        setActiveTabId(fallback?.id ?? null);
      }
      return next;
    });
  }

  async function launchDemo() {
    setCreatingDemo(true);
    try {
      const res = await api.createDemoConnection(false);
      await reloadProfiles();
      setSessions((prev) => [
        ...prev.filter((item) => item.session_id !== res.session.session_id),
        res.session,
      ]);
      openObjects(
        res.session,
        res.session.current_database,
        "main",
        "table",
      );
      openQuery(
        res.session,
        res.session.current_database,
        [
          "-- NaviCow Embedded SQLite Demo",
          "SELECT o.id, c.full_name, o.status, o.total_amount, o.ordered_at",
          "FROM orders o",
          "JOIN customers c ON c.id = o.customer_id",
          "ORDER BY o.ordered_at DESC;",
        ].join("\n"),
      );
      openTable(
        res.session,
        res.session.current_database,
        "main",
        "customers",
      );
      notify(
        "success",
        res.seeded
          ? "Demo SQLite database created and connected (4 tables, 1 view)."
          : "Connected to NaviCow Demo (SQLite).",
      );
    } catch (caught) {
      notify("error", `Demo setup failed: ${errorMessage(caught)}`);
    } finally {
      setCreatingDemo(false);
    }
  }

  function pickInitialDatabase(info: ConnectionInfo): string {
    if (info.current_database.trim()) return info.current_database;
    const systemDbs = new Set([
      "information_schema",
      "mysql",
      "performance_schema",
      "sys",
      "template0",
      "template1",
    ]);
    return (
      info.databases.find((d) => !systemDbs.has(d.toLowerCase())) ??
      info.databases[0] ??
      ""
    );
  }

  async function connect(profile: Profile) {
    setConnectingId(profile.id);
    try {
      const info = await api.connectProfile(profile.id);
      setSessions((prev) => [
        ...prev.filter((session) => session.session_id !== info.session_id),
        info,
      ]);
      notify(
        "success",
        `Connected to ${info.name}${info.via_ssh ? " via SSH" : ""}.`,
      );
      const targetDb = pickInitialDatabase(info);
      const defaultSchema =
        info.driver === "sqlite"
          ? "main"
          : info.driver === "mysql"
            ? targetDb
            : "public";
      openObjects(info, targetDb, defaultSchema, "table");
    } catch (caught) {
      notify("error", `Connection failed: ${errorMessage(caught)}`);
    } finally {
      setConnectingId(null);
    }
  }

  async function disconnect(session: ConnectionInfo) {
    try {
      await api.disconnectSession(session.session_id);
      setSessions((prev) =>
        prev.filter((item) => item.session_id !== session.session_id),
      );
      setTabs((prev) => {
        const remaining = prev.filter((tab) => tab.sessionId !== session.session_id);
        setActiveTabId((curr) =>
          curr && prev.some((tab) => tab.id === curr && tab.sessionId === session.session_id)
            ? remaining[0]?.id ?? null
            : curr,
        );
        return remaining;
      });
      notify("info", `Disconnected from ${session.name}.`);
    } catch (caught) {
      notify("error", errorMessage(caught));
    }
  }

  function deleteProfile(profile: Profile) {
    if (sessions.some((session) => session.profile_id === profile.id)) {
      notify("error", "Disconnect this connection before deleting it.");
      return;
    }
    setDeleteProfileTarget(profile);
  }

  async function confirmDeleteProfile() {
    if (!deleteProfileTarget) return;
    if (sessions.some((session) => session.profile_id === deleteProfileTarget.id)) {
      notify("error", "Disconnect this connection before deleting it.");
      setDeleteProfileTarget(null);
      return;
    }
    setDeleteProfileBusy(true);
    try {
      await api.deleteProfile(deleteProfileTarget.id);
      setProfiles((prev) =>
        prev.filter((item) => item.id !== deleteProfileTarget.id),
      );
      setSavedQueries(deleteQueriesForProfile(deleteProfileTarget.id));
      notify("info", `Deleted connection "${deleteProfileTarget.name}".`);
      setDeleteProfileTarget(null);
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setDeleteProfileBusy(false);
    }
  }

  async function reloadProfiles() {
    try {
      setProfiles(await api.listProfiles());
    } catch (caught) {
      notify("error", errorMessage(caught));
    }
  }

  function currentContext() {
    if (activeTab && activeTab.sessionId) {
      return {
        sessionId: activeTab.sessionId,
        database: activeTab.database ?? "",
        schema:
          activeTab.kind === "table" || activeTab.kind === "objects"
            ? activeTab.schema
            : "",
        table: activeTab.kind === "table" ? activeTab.table : undefined,
      };
    }
    const first = sessions[0];
    if (first) {
      return {
        sessionId: first.session_id,
        database: first.current_database,
        schema: "",
        table: undefined,
      };
    }
    return null;
  }

  function openImport() {
    const context = currentContext();
    if (!context) {
      notify("error", "Open a connection before importing data.");
      return;
    }
    setDialog({ kind: "import", ...context });
  }

  function openExport() {
    if (!activeTab || activeTab.kind !== "table") {
      notify("info", "Select a table first, then choose Export.");
      return;
    }
    setDialog({
      kind: "export",
      sessionId: activeTab.sessionId,
      database: activeTab.database,
      schema: activeTab.schema,
      table: activeTab.table,
    });
  }

  function openTransfer() {
    if (sessions.length === 0) {
      notify("error", "Open at least one connection first.");
      return;
    }
    const context = currentContext();
    setDialog({
      kind: "transfer",
      sessionId: context?.sessionId,
      database: context?.database,
      schema: context?.schema,
    });
  }

  function openSync(mode: "structure" | "data") {
    if (sessions.length === 0) {
      notify("error", "Open at least one connection first.");
      return;
    }
    const context = currentContext();
    setDialog({
      kind: mode,
      sessionId: context?.sessionId,
      database: context?.database,
      schema: context?.schema,
    });
  }

  function openDonateLink(
    event: React.MouseEvent<HTMLAnchorElement>,
    url: string,
  ) {
    if (!isTauri()) return;
    event.preventDefault();
    void api.openExternalUrl(url).catch((caught) => {
      notify("error", errorMessage(caught));
    });
  }

  const sessionForDialog =
    dialog && "sessionId" in dialog && dialog.sessionId
      ? sessions.find((session) => session.session_id === dialog.sessionId) ?? null
      : null;

  const titleSession = activeSession ?? sessions[0] ?? null;

  return (
    <div className="shell">
      <header className="titlebar">
        <button
          className="btn ghost icon mobile-sidebar-btn"
          onClick={() => setSidebarOpen((v) => !v)}
          aria-label="Toggle workspace sidebar"
          aria-expanded={sidebarOpen}
          title="Workspace"
        >
          <IconMenu size={16} />
        </button>
        <div className="brand">
          <LogoMark size={30} />
          <div className="brand-name">
            Navi<span>Cow</span>
          </div>
          <span className="version-pill">0.1.0</span>
        </div>
        <button
          className={`btn ghost icon sidebar-toggle-btn${!sidebarCollapsed ? " active" : ""}`}
          onClick={toggleSidebar}
          title={sidebarCollapsed ? "Show Sidebar (Cmd/Ctrl+B)" : "Hide Sidebar (Cmd/Ctrl+B)"}
          aria-label={sidebarCollapsed ? "Show Sidebar" : "Hide Sidebar"}
          aria-pressed={!sidebarCollapsed}
        >
          <IconSidebar size={16} />
        </button>

        {sessions.length > 0 ? (
          <>
            <button
              className="btn primary"
              onClick={() => {
                const session = activeSession ?? sessions[0];
                if (!session) {
                  notify("error", "Connect to a database first.");
                  return;
                }
                openQuery(session, session.current_database);
              }}
              title="New SQL query (⌘T)"
            >
              <IconTerminal size={14} /> New query
            </button>
            <button className="btn" onClick={openImport} title="Import data">
              <IconImport size={14} /> Import
            </button>
            <button className="btn" onClick={openExport} title="Export table">
              <IconExport size={14} /> Export
            </button>
            <span style={{ width: 1, height: 20, background: "var(--border-soft)" }} />
            <button
              className="btn ghost icon"
              onClick={openTransfer}
              title="Transfer database"
              aria-label="Transfer database"
            >
              <IconTransfer size={16} />
            </button>
            <button
              className="btn ghost icon"
              onClick={() => openSync("structure")}
              title="Sync structure"
              aria-label="Sync structure"
            >
              <IconSync size={16} />
            </button>
            <button
              className="btn ghost icon"
              onClick={() => openSync("data")}
              title="Sync data"
              aria-label="Sync data"
            >
              <IconDatabase size={16} />
            </button>
            <button
              className="btn"
              onClick={openModel}
              title="Open Visual Schema & ER Modeler"
            >
              <IconDiagram size={14} /> Model
            </button>
          </>
        ) : null}

        <div className="titlebar-actions">
          {connectingId ? <Spinner label="Connecting..." /> : null}
          {titleSession ? (
            <span className="chip" title={titleSession.server_version}>
              <span
                className="status-dot"
                style={{ width: 6, height: 6, borderRadius: 3 }}
              />
              {titleSession.name}
              {titleSession.via_ssh ? <span className="badge">SSH</span> : null}
            </span>
          ) : (
            <span className="chip">No connection</span>
          )}
          <button
            className="btn sm ghost donate-trigger"
            onClick={() => setDialog({ kind: "donate" })}
            title="Donate to support NaviCow (Min. $5 USD)"
            aria-label="Donate (Min. $5 USD)"
          >
            <IconHeart size={14} />
            <span>Donate</span>
          </button>
          <button
            className="btn ghost icon"
            onClick={() =>
              setTheme((prev) => (prev === "dark" ? "light" : "dark"))
            }
            title={
              theme === "dark"
                ? "Switch to Light Studio theme"
                : "Switch to Dark Obsidian theme"
            }
            aria-label="Toggle color theme"
          >
            {theme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
          </button>
          <button
            className="btn ghost icon"
            onClick={() => setDialog({ kind: "connection", profile: null })}
            title="Manage connections"
            aria-label="New connection"
          >
            <IconServer size={16} />
          </button>
        </div>
      </header>

      <div className="workspace">
        <Sidebar
          profiles={profiles}
          sessions={sessions}
          activeSessionId={sidebarSessionId}
          activeTableKey={activeTableKey}
          savedQueries={savedQueries}
          queryClipboard={queryClipboard}
          width={sidebarWidth}
          collapsed={sidebarCollapsed}
          onToggleCollapse={toggleSidebar}
          mobileOpen={sidebarOpen}
          onCloseMobile={() => setSidebarOpen(false)}
          onNewProfile={() => setDialog({ kind: "connection", profile: null })}
          onEditProfile={(profile) => setDialog({ kind: "connection", profile })}
          onDeleteProfile={(profile) => void deleteProfile(profile)}
          onConnect={(profile) => void connect(profile)}
          onDisconnect={(session) => void disconnect(session)}
          onOpenQuery={openQuery}
          onOpenSavedQuery={openSavedQuery}
          onDeleteSavedQuery={(id) => {
            setSavedQueries(deleteSavedQuery(id));
            notify("info", "Saved query deleted.");
          }}
          onCopyQueries={(clip) => {
            setQueryClipboard(clip);
            notify(
              "info",
              `Copied ${clip.queries.length} ${clip.sourceDriver.toUpperCase()} query(s) from ${clip.sourceProfileName}.`,
            );
          }}
          onPasteQueries={(targetProfile, targetDb) => {
            if (!queryClipboard) return;
            try {
              const res = pasteQueriesToProfile({
                clipboard: queryClipboard,
                targetProfileId: targetProfile.id,
                targetDriver: targetProfile.driver,
                targetDatabase: targetDb,
              });
              setSavedQueries(res.all);
              notify(
                "success",
                `Pasted ${res.pasted} query(s) into ${targetProfile.name}.`,
              );
            } catch (caught) {
              notify("error", errorMessage(caught));
            }
          }}
          onOpenTable={(session, database, schema, table) =>
            openTable(session, database, schema, table, false)
          }
          onOpenObjects={openObjects}
          onDesignTable={(session, database, schema, table) =>
            openTable(session, database, schema, table, true)
          }
          onImportTable={(session, database, schema, table) =>
            setDialog({
              kind: "import",
              sessionId: session.session_id,
              database,
              schema,
              table,
            })
          }
          onExportTable={(session, database, schema, table, opts) =>
            setDialog({
              kind: "export",
              sessionId: session.session_id,
              database,
              schema,
              table,
              initialFormat: opts?.format,
              initialStructureOnly: opts?.structureOnly,
            })
          }
          onReverseToModel={(session, database, schema) =>
            openModelFor(session, database, schema, true)
          }
          refreshToken={tableRefresh}
          onSchemaChanged={() => setTableRefresh((value) => value + 1)}
          onProfilesChanged={() => void reloadProfiles()}
          notify={notify}
        />
        {!sidebarCollapsed ? (
          <div
            className={`sidebar-resizer${resizingSidebar ? " active" : ""}`}
            onMouseDown={startSidebarResize}
            onDoubleClick={() => {
              setSidebarWidth(292);
              try {
                window.localStorage.setItem("navicow.sidebarWidth", "292");
              } catch {
                // ignore
              }
            }}
            title="Drag to resize sidebar (double-click to reset)"
            role="separator"
            aria-orientation="vertical"
          />
        ) : (
          <button
            type="button"
            className="sidebar-collapsed-rail"
            onClick={toggleSidebar}
            title="Show Workspace Sidebar (Cmd/Ctrl+B)"
            aria-label="Show Workspace Sidebar"
          >
            <IconSidebar size={15} />
          </button>
        )}

        <main className="main">
          <div className="tabbar" role="tablist" aria-label="Open tabs">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                className={`tab${tab.id === activeTabId ? " active" : ""}`}
                role="tab"
                aria-selected={tab.id === activeTabId}
                tabIndex={0}
                onClick={() => setActiveTabId(tab.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setActiveTabId(tab.id);
                  }
                }}
              >
                {tab.kind === "table" ? (
                  <span
                    className={`type ${
                      tab.mode === "edit"
                        ? "mode-edit"
                        : tab.mode === "design"
                          ? "mode-design"
                          : "mode-table"
                    }`}
                  >
                    {tab.mode === "edit"
                      ? "EDIT"
                      : tab.mode === "design"
                        ? "DESIGN"
                        : "TABLE"}
                  </span>
                ) : tab.kind === "query" ? (
                  <span className={`type ${tab.dirty ? "mode-edit" : "mode-query"}`}>
                    {tab.dirty ? "EDIT" : "QUERY"}
                  </span>
                ) : tab.kind === "objects" ? (
                  <span className="type mode-objects">OBJECTS</span>
                ) : (
                  <span className="type mode-model">MODEL</span>
                )}
                {tab.kind === "table" && tab.hasFilter ? (
                  <span className="tab-flt" title="Filter/Sort saved">
                    FLT
                  </span>
                ) : null}
                <span className="label" title={tab.title}>
                  {tab.title}
                </span>
                <button
                  className="close"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(tab.id);
                  }}
                  title={`Close ${tab.title}`}
                  aria-label={`Close ${tab.title}`}
                >
                  <IconX size={11} />
                </button>
              </div>
            ))}
          </div>

          <div className="tab-stack">
            {tabs.map((tab) => {
              if (tab.kind === "model") {
                return (
                  <div key={tab.id} className="tab-host" hidden={tab.id !== activeTabId}>
                    <ModelTab
                      sessions={sessions}
                      initialSessionId={tab.sessionId}
                      initialDatabase={tab.database}
                      initialSchema={tab.schema}
                      autoReverse={tab.autoReverse}
                      notify={notify}
                    />
                  </div>
                );
              }
              const session = sessions.find(
                (item) => item.session_id === tab.sessionId,
              );
              if (!session) {
                return (
                  <div key={tab.id} className="tab-host" hidden={tab.id !== activeTabId}>
                    <div className="empty-panel">
                      This tab belongs to a closed connection.
                    </div>
                  </div>
                );
              }
              if (tab.kind === "query") {
                return (
                  <div
                    key={tab.id}
                    className="tab-host"
                    hidden={tab.id !== activeTabId}
                  >
                    <SqlTab
                      sessionId={tab.sessionId}
                      profileId={session.profile_id}
                      driver={session.driver}
                      database={tab.database}
                      databases={session.databases}
                      initialSql={tab.initialSql}
                      savedQueryId={tab.savedQueryId}
                      savedQueryName={tab.savedQueryName}
                      onSavedQuery={(saved) => {
                        setSavedQueries(loadSavedQueries());
                        setTabs((prev) =>
                          prev.map((item) =>
                            item.id === tab.id && item.kind === "query"
                              ? {
                                  ...item,
                                  title: formatTabTitle(session.name, tab.database, saved.name),
                                  queryLabel: saved.name,
                                  dirty: false,
                                  savedQueryId: saved.id,
                                  savedQueryName: saved.name,
                                }
                              : item,
                          ),
                        );
                      }}
                      onStatusChange={(status) => {
                        setTabs((prev) => {
                          const target = prev.find((item) => item.id === tab.id);
                          if (!target || target.kind !== "query") return prev;
                          const label = status.queryName || target.queryLabel;
                          const nextTitle = formatTabTitle(session.name, status.database, label);
                          if (
                            target.dirty === status.dirty &&
                            target.database === status.database &&
                            target.queryLabel === label &&
                            target.title === nextTitle
                          ) {
                            return prev;
                          }
                          return prev.map((item) =>
                            item.id === tab.id && item.kind === "query"
                              ? {
                                  ...item,
                                  dirty: status.dirty,
                                  database: status.database,
                                  queryLabel: label,
                                  title: nextTitle,
                                }
                              : item,
                          );
                        });
                      }}
                      onSchemaChanged={() => setTableRefresh((value) => value + 1)}
                      notify={notify}
                    />
                  </div>
                );
              }
              if (tab.kind === "objects") {
                return (
                  <div key={tab.id} className="tab-host" hidden={tab.id !== activeTabId}>
                    <ObjectsTab
                      session={session}
                      database={tab.database}
                      schema={tab.schema}
                      initialCategory={tab.category}
                      refreshToken={tableRefresh}
                      onOpenTable={(table, designMode) =>
                        openTable(session, tab.database, tab.schema, table, Boolean(designMode))
                      }
                      onOpenQuery={(objectName) =>
                        openQuery(session, tab.database, undefined, objectName)
                      }
                      onImport={(table) =>
                        setDialog({
                          kind: "import",
                          sessionId: session.session_id,
                          database: tab.database,
                          schema: tab.schema,
                          table,
                        })
                      }
                      onExport={(table, opts) =>
                        setDialog({
                          kind: "export",
                          sessionId: session.session_id,
                          database: tab.database,
                          schema: tab.schema,
                          table,
                          initialFormat: opts?.format,
                          initialStructureOnly: opts?.structureOnly,
                        })
                      }
                      onReverseToModel={() =>
                        openModelFor(session, tab.database, tab.schema, true)
                      }
                      onChangeDatabase={(nextDb, nextSchema) =>
                        setTabs((prev) =>
                          prev.map((item) =>
                            item.id === tab.id && item.kind === "objects"
                              ? {
                                  ...item,
                                  database: nextDb,
                                  schema: nextSchema,
                                  title: formatTabTitle(session.name, nextDb, "Objects"),
                                }
                              : item,
                          ),
                        )
                      }
                      onObjectsChanged={() => setTableRefresh((value) => value + 1)}
                      notify={notify}
                    />
                  </div>
                );
              }
              return (
                <div key={tab.id} className="tab-host" hidden={tab.id !== activeTabId}>
                  <TableTab
                    sessionId={tab.sessionId}
                    profileId={session.profile_id}
                    connectionName={session.name}
                    database={tab.database}
                    schema={tab.schema}
                    table={tab.table}
                    driver={session.driver}
                    designRequestToken={tab.designRequestToken}
                    refreshToken={tableRefresh}
                    onStatusChange={(status) => {
                      setTabs((prev) => {
                        const target = prev.find((item) => item.id === tab.id);
                        if (!target || target.kind !== "table") return prev;
                        if (
                          target.mode === status.mode &&
                          Boolean(target.hasFilter) === status.hasFilter
                        ) {
                          return prev;
                        }
                        return prev.map((item) =>
                          item.id === tab.id && item.kind === "table"
                            ? { ...item, mode: status.mode, hasFilter: status.hasFilter }
                            : item,
                        );
                      });
                    }}
                    notify={notify}
                    onExport={() =>
                      setDialog({
                        kind: "export",
                        sessionId: tab.sessionId,
                        database: tab.database,
                        schema: tab.schema,
                        table: tab.table,
                      })
                    }
                  />
                </div>
              );
            })}

            {tabs.length === 0 ? (
              <Welcome
                hasSessions={sessions.length > 0}
                profiles={profiles}
                creatingDemo={creatingDemo}
                onNewConnection={() => setDialog({ kind: "connection", profile: null })}
                onLaunchDemo={() => void launchDemo()}
                onNewQuery={() => {
                  const session = sessions[0];
                  if (session) openQuery(session, session.current_database);
                  else setDialog({ kind: "connection", profile: null });
                }}
                onConnectProfile={(profile) => void connect(profile)}
                onOpenDonateLink={openDonateLink}
              />
            ) : null}
          </div>
        </main>
      </div>

      <footer className="statusbar">
        <span className="status-dot" />
        <span>
          {sessions.length} session{sessions.length === 1 ? "" : "s"}
        </span>
        {activeSession ? (
          <>
            <span className="muted">·</span>
            <span className="truncate" style={{ maxWidth: 240 }}>
              {activeSession.name} / {activeTab?.database || activeSession.current_database}
            </span>
            <span className="chip">{activeSession.driver}</span>
            {activeSession.via_ssh ? <span className="chip ssh">SSH</span> : null}
          </>
        ) : null}
        <div className="spacer" />
        {latestProgress ? (
          <span className="progress-inline" title={latestProgress.message}>
            <ProgressBar
              current={latestProgress.current}
              total={latestProgress.total}
            />
            <span className="truncate" style={{ maxWidth: 320 }}>
              {latestProgress.message}
            </span>
          </span>
        ) : null}
        <span className="muted">{titleSession?.server_version ?? "ready"}</span>
      </footer>

      <ToastStack
        items={toasts}
        onDismiss={(id) =>
          setToasts((prev) => prev.filter((toast) => toast.id !== id))
        }
      />

      {dialog?.kind === "connection" ? (
        <ConnectionDialog
          profile={dialog.profile}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            void reloadProfiles();
          }}
          notify={notify}
        />
      ) : null}

      {dialog?.kind === "import" && sessionForDialog ? (
        <ImportWizard
          session={sessionForDialog}
          database={dialog.database}
          schema={dialog.schema}
          table={dialog.table}
          onClose={() => setDialog(null)}
          onDone={() => setTableRefresh((value) => value + 1)}
          notify={notify}
        />
      ) : null}

      {dialog?.kind === "export" && sessionForDialog ? (
        <ExportWizard
          session={sessionForDialog}
          database={dialog.database}
          schema={dialog.schema}
          table={dialog.table}
          initialFormat={dialog.initialFormat}
          initialStructureOnly={dialog.initialStructureOnly}
          onClose={() => setDialog(null)}
          notify={notify}
        />
      ) : null}

      {dialog?.kind === "transfer" ? (
        <TransferWizard
          sessions={sessions}
          profiles={profiles}
          initialSessionId={dialog.sessionId}
          initialDatabase={dialog.database}
          initialSchema={dialog.schema}
          onClose={() => setDialog(null)}
          onDone={() => setTableRefresh((value) => value + 1)}
          notify={notify}
        />
      ) : null}

      {dialog?.kind === "structure" ? (
        <StructureSyncWizard
          sessions={sessions}
          profiles={profiles}
          initialSessionId={dialog.sessionId}
          initialDatabase={dialog.database}
          initialSchema={dialog.schema}
          onClose={() => setDialog(null)}
          onDone={() => setTableRefresh((value) => value + 1)}
          notify={notify}
        />
      ) : null}

      {dialog?.kind === "data" ? (
        <SyncWizard
          mode="data"
          sessions={sessions}
          profiles={profiles}
          initialSessionId={dialog.sessionId}
          initialDatabase={dialog.database}
          initialSchema={dialog.schema}
          onClose={() => setDialog(null)}
          onDone={() => setTableRefresh((value) => value + 1)}
          notify={notify}
        />
      ) : null}

      {dialog?.kind === "donate" ? (
        <Modal
          title="Support NaviCow"
          subtitle="Minimum $5 USD"
          onClose={() => setDialog(null)}
          footer={
            <button className="btn ghost" onClick={() => setDialog(null)}>
              Close
            </button>
          }
        >
          <div className="row-gap">
            <Notice>
              Support ongoing NaviCow development via GitHub Sponsors (omysurya) or
              Saweria. Minimum contribution is <strong>$5 USD</strong>.
            </Notice>
            <div className="donate-actions">
              <a
                className="btn primary donate-btn"
                href={DONATE_LINKS.github}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openDonateLink(event, DONATE_LINKS.github)}
                title="Donate via GitHub Sponsors @omysurya (Min. $5 USD)"
              >
                <span className="donate-btn-label">
                  <IconHeart size={14} /> Donate via GitHub (omysurya)
                </span>
                <IconExternal size={13} />
              </a>
              <a
                className="btn donate-btn"
                href={DONATE_LINKS.saweria}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openDonateLink(event, DONATE_LINKS.saweria)}
                title="Donate via Saweria omysurya (Min. $5 USD)"
              >
                <span className="donate-btn-label">
                  <IconHeart size={14} /> Donate via Saweria
                </span>
                <IconExternal size={13} />
              </a>
            </div>
          </div>
        </Modal>
      ) : null}

      {deleteProfileTarget ? (
        <ConfirmDialog
          title={`Delete Connection: ${deleteProfileTarget.name}`}
          message={`Delete only the connection '${deleteProfileTarget.name}'?${
            deleteProfileTarget.group
              ? ` Workspace group '${deleteProfileTarget.group}' and other connections will not be affected.`
              : " Other connections will not be affected."
          } Stored passwords for this connection will be removed from the OS keychain.`}
          confirmLabel="Delete Connection"
          danger
          busy={deleteProfileBusy}
          onConfirm={() => void confirmDeleteProfile()}
          onCancel={() => {
            if (!deleteProfileBusy) setDeleteProfileTarget(null);
          }}
        />
      ) : null}
    </div>
  );
}

function Welcome({
  hasSessions,
  profiles,
  creatingDemo,
  onNewConnection,
  onLaunchDemo,
  onNewQuery,
  onConnectProfile,
  onOpenDonateLink,
}: {
  hasSessions: boolean;
  profiles: Profile[];
  creatingDemo: boolean;
  onNewConnection: () => void;
  onLaunchDemo: () => void;
  onNewQuery: () => void;
  onConnectProfile: (profile: Profile) => void;
  onOpenDonateLink: (
    event: React.MouseEvent<HTMLAnchorElement>,
    url: string,
  ) => void;
}) {
  return (
    <div className="welcome">
      <div className="launchpad">
        <div className="launchpad-main">
          <LogoMark size={46} />
          <h1>
            Every database,
            <br />
            one <em>steady hand</em>.
          </h1>
          <p className="lead">
            NaviCow is a cross-platform studio for PostgreSQL, MySQL/MariaDB, and
            SQLite. Move data, compare schemas, write queries, and tunnel through
            SSH from one desktop workspace.
          </p>
          <div className="welcome-actions">
            <button
              className="btn primary"
              onClick={onNewConnection}
              title="Create a new database connection"
            >
              <IconPlus size={14} /> New connection
            </button>
            <button
              className="btn"
              onClick={onLaunchDemo}
              disabled={creatingDemo}
              title="Create and connect to an embedded SQLite demo database"
            >
              <IconDatabase size={14} />
              {creatingDemo ? "Creating demo..." : "Try Demo (SQLite)"}
            </button>
            {hasSessions ? (
              <button
                className="btn"
                onClick={onNewQuery}
                title="Open a new SQL query editor"
              >
                <IconTerminal size={14} /> Open SQL editor
              </button>
            ) : null}
          </div>

          {profiles.length > 0 ? (
            <div className="quick-profiles">
              <div className="quick-profiles-title">
                Saved connections ({profiles.length})
              </div>
              <div className="quick-profile-list">
                {profiles.slice(0, 6).map((profile) => (
                  <button
                    key={profile.id}
                    className="quick-profile-btn"
                    onClick={() => onConnectProfile(profile)}
                    title={`Connect to ${profile.name} (${profile.driver})`}
                  >
                    <span
                      className="color-dot"
                      style={{ background: profile.color || "var(--accent)" }}
                    />
                    <span className="truncate" style={{ flex: 1 }}>
                      {profile.name}
                    </span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {profile.driver}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="welcome-meta">
            <span>PostgreSQL, MySQL, MariaDB, SQLite</span>
            <span>Native and SSH direct-tcpip tunnels</span>
            <span>Windows, Linux, macOS</span>
          </div>
        </div>

        <div className="launchpad-side">
          <div className="studio-panel">
            <h2>Core Workspace</h2>
            <ul className="capability-list">
              <li>
                <strong>SQL Editor &amp; Code Insight</strong>
                <span>
                  Schema-aware syntax highlight, autocomplete, formatter, and
                  export to XLSX, ODS, CSV, TSV, TXT, and JSON.
                </span>
              </li>
              <li>
                <strong>Tables, Records &amp; ER Modeler</strong>
                <span>
                  Inline grid editing with confirmation dialogs, bulk column
                  altering, reverse engineering, and SQL model import.
                </span>
              </li>
              <li>
                <strong>Import, Transfer &amp; Sync</strong>
                <span>
                  phpMyAdmin/MariaDB/MySQL SQL dump compatibility, data masking,
                  and structure/data diff previews.
                </span>
              </li>
            </ul>
          </div>

          <div className="studio-panel">
            <h2>Editor Shortcuts</h2>
            <div className="shortcut-list">
              <div className="shortcut-row">
                <span>Run SQL script</span>
                <span>
                  <kbd>Cmd/Ctrl</kbd> + <kbd>Enter</kbd>
                </span>
              </div>
              <div className="shortcut-row">
                <span>Trigger autocomplete</span>
                <span>
                  <kbd>Ctrl</kbd> + <kbd>Space</kbd>
                </span>
              </div>
              <div className="shortcut-row">
                <span>Format SQL</span>
                <span>
                  <kbd>Shift</kbd> + <kbd>Cmd/Ctrl</kbd> + <kbd>F</kbd>
                </span>
              </div>
              <div className="shortcut-row">
                <span>Save query to connection</span>
                <span>
                  <kbd>Cmd/Ctrl</kbd> + <kbd>S</kbd>
                </span>
              </div>
              <div className="shortcut-row">
                <span>Go to declaration / Rename</span>
                <span>
                  <kbd>F12</kbd> / <kbd>F2</kbd>
                </span>
              </div>
            </div>
          </div>

          <div className="studio-panel">
            <div className="donate-head">
              <h2>Support NaviCow</h2>
              <span className="donate-min">Min. $5 USD</span>
            </div>
            <p className="donate-desc">
              Support development via GitHub Sponsors (omysurya) or Saweria with a
              minimum donation of $5 USD.
            </p>
            <div className="donate-actions">
              <a
                className="btn donate-btn"
                href={DONATE_LINKS.github}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => onOpenDonateLink(event, DONATE_LINKS.github)}
                title="Donate via GitHub Sponsors @omysurya (Min. $5 USD)"
              >
                <span className="donate-btn-label">
                  <IconHeart size={13} /> Donate via GitHub (omysurya)
                </span>
                <IconExternal size={12} />
              </a>
              <a
                className="btn donate-btn"
                href={DONATE_LINKS.saweria}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => onOpenDonateLink(event, DONATE_LINKS.saweria)}
                title="Donate via Saweria omysurya (Min. $5 USD)"
              >
                <span className="donate-btn-label">
                  <IconHeart size={13} /> Donate via Saweria
                </span>
                <IconExternal size={12} />
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
