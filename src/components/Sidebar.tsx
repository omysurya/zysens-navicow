import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import type {
  ConnectionInfo,
  DbObject,
  Driver,
  ExportFormat,
  ObjectKind,
  Profile,
  TableSchema,
} from "../types";
import type { QueryClipboard, SavedQuery } from "../lib/savedQueries";
import {
  dropDatabaseSql,
  dropObjectSql,
  duplicateTableSql,
  emptyTableSql,
  truncateTableSql,
} from "../lib/objectDdl";
import type { ObjectCategory } from "./ObjectsTab";
import {
  CreateDatabaseModal,
  CreateSequenceModal,
  RenameGroupModal,
  RoutineCrudModal,
  TriggerCrudModal,
  ViewCrudModal,
} from "./ObjectCrudModals";
import {
  IconChevronDown,
  IconChevronRight,
  IconDatabase,
  IconDatabaseClose,
  IconDatabaseOpen,
  IconEdit,
  IconFolder,
  IconPlug,
  IconRefresh,
  IconSchema,
  IconSidebar,
  IconTable,
  IconTerminal,
  IconTrash,
  IconUnplug,
  IconView,
  IconPlus,
  IconX,
} from "./Icons";
import { ConfirmDialog, ContextMenu, type ContextMenuItem, Modal, Notice } from "./ui";

type Notify = (kind: "success" | "error" | "info", message: string) => void;

interface SidebarProps {
  profiles: Profile[];
  sessions: ConnectionInfo[];
  activeSessionId: string | null;
  activeTableKey: string | null;
  onNewProfile: () => void;
  onEditProfile: (profile: Profile) => void;
  onDeleteProfile: (profile: Profile) => void;
  onConnect: (profile: Profile) => void;
  onDisconnect: (session: ConnectionInfo) => void;
  onOpenQuery: (
    session: ConnectionInfo,
    database: string,
    initialSql?: string,
    customName?: string,
  ) => void;
  onOpenSavedQuery: (session: ConnectionInfo, query: SavedQuery) => void;
  onDeleteSavedQuery: (queryId: string) => void;
  onCopyQueries: (clipboard: QueryClipboard) => void;
  onPasteQueries: (profile: Profile, targetDatabase: string) => void;
  onOpenTable: (
    session: ConnectionInfo,
    database: string,
    schema: string,
    table: string,
  ) => void;
  onOpenObjects?: (
    session: ConnectionInfo,
    database: string,
    schema: string,
    category: ObjectCategory,
  ) => void;
  onDesignTable?: (
    session: ConnectionInfo,
    database: string,
    schema: string,
    table: string,
  ) => void;
  onImportTable?: (
    session: ConnectionInfo,
    database: string,
    schema: string,
    table?: string,
  ) => void;
  onExportTable?: (
    session: ConnectionInfo,
    database: string,
    schema: string,
    table: string,
    opts?: { format?: ExportFormat; structureOnly?: boolean },
  ) => void;
  onReverseToModel?: (session: ConnectionInfo, database: string, schema?: string) => void;
  refreshToken?: number;
  onSchemaChanged?: () => void;
  width?: number;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  savedQueries: SavedQuery[];
  queryClipboard: QueryClipboard | null;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onProfilesChanged?: () => void;
  notify: Notify;
}

export const tableKey = (
  sessionId: string,
  database: string,
  schema: string,
  table: string,
) => `${sessionId}|${database}|${schema}|${table}`;

const driverShort: Record<Driver, string> = {
  mysql: "MySQL",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
};

interface NewTableCol {
  name: string;
  type: string;
  pk: boolean;
  nullable: boolean;
}

function quoteIdent(driver: Driver, name: string): string {
  if (driver === "mysql") return `\`${name.replace(/`/g, "``")}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteTable(driver: Driver, schema: string, table: string): string {
  if (schema && driver !== "sqlite") {
    return `${quoteIdent(driver, schema)}.${quoteIdent(driver, table)}`;
  }
  return quoteIdent(driver, table);
}

function loadWorkspaceGroups(): string[] {
  try {
    const raw = window.localStorage.getItem("navicow.workspaceGroups");
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function saveWorkspaceGroups(groups: string[]) {
  try {
    window.localStorage.setItem("navicow.workspaceGroups", JSON.stringify(groups));
  } catch {
    // ignore storage errors
  }
}

export function Sidebar(props: SidebarProps) {
  const {
    profiles,
    sessions,
    activeSessionId,
    activeTableKey,
    onNewProfile,
    onEditProfile,
    onDeleteProfile,
    onConnect,
    onDisconnect,
    onOpenQuery,
    onOpenSavedQuery,
    onDeleteSavedQuery,
    onCopyQueries,
    onPasteQueries,
    onOpenTable,
    onOpenObjects,
    onDesignTable,
    onImportTable,
    onExportTable,
    onReverseToModel,
    refreshToken,
    onSchemaChanged,
    width,
    collapsed = false,
    onToggleCollapse,
    savedQueries,
    queryClipboard,
    mobileOpen = false,
    onCloseMobile,
    onProfilesChanged,
    notify,
  } = props;

  const [expandedQueryFolders, setExpandedQueryFolders] = useState<
    Record<string, boolean>
  >({});
  const [selectedQueryIds, setSelectedQueryIds] = useState<Set<string>>(
    () => new Set(),
  );

  const [customGroups, setCustomGroups] = useState<string[]>(() =>
    loadWorkspaceGroups(),
  );
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [moveGroupTarget, setMoveGroupTarget] = useState<Profile | null>(null);
  const [moveGroupValue, setMoveGroupValue] = useState("");
  const [groupBusy, setGroupBusy] = useState(false);

  const [renameGroupTarget, setRenameGroupTarget] = useState<string | null>(null);
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<string | null>(null);
  const suppressedGroupRef = useRef<string | null>(null);

  useEffect(() => {
    const suppressed = suppressedGroupRef.current;
    if (
      suppressed &&
      !profiles.some((p) => (p.group?.trim() || "Ungrouped") === suppressed)
    ) {
      suppressedGroupRef.current = null;
    }
    const activeSuppressed = suppressedGroupRef.current;
    setCustomGroups((prev) => {
      const additions: string[] = [];
      for (const p of profiles) {
        const g = p.group?.trim();
        if (
          g &&
          g !== "Ungrouped" &&
          g !== activeSuppressed &&
          !prev.includes(g) &&
          !additions.includes(g)
        ) {
          additions.push(g);
        }
      }
      if (additions.length === 0) return prev;
      const next = [...prev, ...additions];
      saveWorkspaceGroups(next);
      return next;
    });
  }, [profiles]);

  const [createDbSession, setCreateDbSession] = useState<ConnectionInfo | null>(null);
  const [deleteQueryTarget, setDeleteQueryTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [dropDbTarget, setDropDbTarget] = useState<{
    session: ConnectionInfo;
    database: string;
  } | null>(null);

  const [viewModal, setViewModal] = useState<{
    mode: "create" | "replace";
    session: ConnectionInfo;
    database: string;
    schema: string;
    initialName?: string;
  } | null>(null);
  const [routineModal, setRoutineModal] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
  } | null>(null);
  const [triggerModal, setTriggerModal] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
    tables: string[];
  } | null>(null);
  const [sequenceModal, setSequenceModal] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
  } | null>(null);
  const [dropObjTarget, setDropObjTarget] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
    obj: DbObject;
  } | null>(null);

  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>({});
  const [expandedDatabases, setExpandedDatabases] = useState<Record<string, boolean>>({});
  const [expandedSchemas, setExpandedSchemas] = useState<Record<string, boolean>>({});
  const prevRefreshTokenRef = useRef(refreshToken);
  const seenSessionsRef = useRef<Set<string>>(new Set());
  const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>({});
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [expandedTableSub, setExpandedTableSub] = useState<Record<string, boolean>>({});
  const [tableSchemas, setTableSchemas] = useState<Record<string, TableSchema>>({});
  const [sidebarSearch, setSidebarSearch] = useState("");
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);
  const [maintConfirm, setMaintConfirm] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
    title: string;
    message: string;
    statements: string[];
    confirmLabel: string;
    successMsg: string;
  } | null>(null);
  const [duplicateTarget, setDuplicateTarget] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
    table: string;
    withData: boolean;
  } | null>(null);
  const [duplicateName, setDuplicateName] = useState("");
  const [databases, setDatabases] = useState<Record<string, string[]>>({});
  const [schemas, setSchemas] = useState<Record<string, string[]>>({});
  const [objects, setObjects] = useState<Record<string, DbObject[]>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const [createTarget, setCreateTarget] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
  } | null>(null);
  const [newTableName, setNewTableName] = useState("");
  const [newCols, setNewCols] = useState<NewTableCol[]>([
    { name: "id", type: "INTEGER", pk: true, nullable: false },
    { name: "name", type: "TEXT", pk: false, nullable: false },
  ]);
  const [ddlBusy, setDdlBusy] = useState(false);

  const [renameTarget, setRenameTarget] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
    table: string;
  } | null>(null);
  const [renameNewName, setRenameNewName] = useState("");

  const [dropTarget, setDropTarget] = useState<{
    session: ConnectionInfo;
    database: string;
    schema: string;
    table: string;
  } | null>(null);

  // Evict cached metadata for disconnected sessions so memory stays clean.
  useEffect(() => {
    const activeIds = new Set(sessions.map((s) => s.session_id));
    const pruneBySession = <T,>(prev: Record<string, T>): Record<string, T> => {
      let changed = false;
      const next: Record<string, T> = {};
      for (const [k, v] of Object.entries(prev)) {
        const sid = k.split("|")[0];
        if (activeIds.has(sid)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    };
    setExpandedSessions((prev) => pruneBySession(prev));
    setExpandedDatabases((prev) => pruneBySession(prev));
    setExpandedSchemas((prev) => pruneBySession(prev));
    setExpandedCategories((prev) => pruneBySession(prev));
    setExpandedTables((prev) => pruneBySession(prev));
    setExpandedTableSub((prev) => pruneBySession(prev));
    setTableSchemas((prev) => pruneBySession(prev));
    setDatabases((prev) => pruneBySession(prev));
    setSchemas((prev) => pruneBySession(prev));
    setObjects((prev) => pruneBySession(prev));
    setLoading((prev) => pruneBySession(prev));
    setErrors((prev) => pruneBySession(prev));

    for (const id of Array.from(seenSessionsRef.current)) {
      if (!activeIds.has(id)) {
        seenSessionsRef.current.delete(id);
      }
    }
    for (const session of sessions) {
      if (seenSessionsRef.current.has(session.session_id)) continue;
      seenSessionsRef.current.add(session.session_id);
      setExpandedSessions((prev) => ({ ...prev, [session.session_id]: true }));
      if (session.databases.length > 0) {
        setDatabases((prev) => ({ ...prev, [session.session_id]: session.databases }));
      } else {
        void ensureDatabases(session);
      }
      const profileForSession = profiles.find((p) => p.id === session.profile_id);
      if (profileForSession) {
        const grp = profileForSession.group?.trim() || "Ungrouped";
        setCollapsedGroups((prev) => ({ ...prev, [grp]: false }));
      }
    }
  }, [sessions]); // eslint-disable-line react-hooks/exhaustive-deps

  const groupedProfiles = useMemo(() => {
    const map = new Map<string, Profile[]>();
    for (const g of customGroups) {
      if (!map.has(g)) map.set(g, []);
    }
    for (const p of profiles) {
      const g = p.group?.trim() || "Ungrouped";
      const list = map.get(g) ?? [];
      list.push(p);
      map.set(g, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => {
      if (a === "Ungrouped") return 1;
      if (b === "Ungrouped") return -1;
      return a.localeCompare(b);
    });
  }, [profiles, customGroups]);

  const allGroupNames = useMemo(() => {
    const set = new Set<string>(customGroups);
    for (const p of profiles) {
      const g = p.group?.trim();
      if (g) set.add(g);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [profiles, customGroups]);

  function addGroup() {
    const trimmed = newGroupName.trim();
    if (!trimmed) return;
    if (!customGroups.includes(trimmed)) {
      const next = [...customGroups, trimmed];
      setCustomGroups(next);
      saveWorkspaceGroups(next);
    }
    setNewGroupName("");
    setNewGroupOpen(false);
  }

  async function saveMovedGroup() {
    if (!moveGroupTarget) return;
    const trimmed = moveGroupValue.trim();
    if (trimmed && !customGroups.includes(trimmed)) {
      const next = [...customGroups, trimmed];
      setCustomGroups(next);
      saveWorkspaceGroups(next);
    }
    setGroupBusy(true);
    try {
      await api.saveProfile({
        ...moveGroupTarget,
        group: trimmed ? trimmed : null,
      });
      setMoveGroupTarget(null);
      onProfilesChanged?.();
      notify("success", `Updated group for '${moveGroupTarget.name}'.`);
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setGroupBusy(false);
    }
  }

  async function ensureDatabases(session: ConnectionInfo) {
    const key = session.session_id;
    if ((databases[key]?.length ?? 0) > 0 || loading[key]) return;
    setLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const list = await api.listDatabases(session.session_id);
      setDatabases((prev) => ({ ...prev, [key]: list }));
    } catch (error) {
      setErrors((prev) => ({ ...prev, [key]: errorMessage(error) }));
    } finally {
      setLoading((prev) => ({ ...prev, [key]: false }));
    }
  }

  async function ensureSchemas(session: ConnectionInfo, database: string) {
    const key = `${session.session_id}|${database}`;
    if (schemas[key] || loading[key]) return;
    setLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const list = await api.listSchemas(session.session_id, database);
      setSchemas((prev) => ({ ...prev, [key]: list }));
      if (list.length > 0) {
        const defaultSchema = list.includes("public") ? "public" : list[0];
        setExpandedSchemas((prev) => ({ ...prev, [`${key}|${defaultSchema}`]: true }));
        await loadObjects(session, database, defaultSchema);
      }
    } catch (error) {
      setErrors((prev) => ({ ...prev, [key]: errorMessage(error) }));
    } finally {
      setLoading((prev) => ({ ...prev, [key]: false }));
    }
  }

  async function loadObjects(
    session: ConnectionInfo,
    database: string,
    schema: string,
  ) {
    const key = `${session.session_id}|${database}|${schema}`;
    setLoading((prev) => ({ ...prev, [key]: true }));
    setErrors((prev) => {
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    try {
      const list = await api.listObjects(session.session_id, database, schema);
      setObjects((prev) => ({ ...prev, [key]: list }));
    } catch (error) {
      setErrors((prev) => ({ ...prev, [key]: errorMessage(error) }));
    } finally {
      setLoading((prev) => ({ ...prev, [key]: false }));
    }
  }

  function toggleSession(session: ConnectionInfo) {
    const id = session.session_id;
    const open = !expandedSessions[id];
    setExpandedSessions((prev) => ({ ...prev, [id]: open }));
    if (open) {
      if (!databases[id] && session.databases.length > 0) {
        setDatabases((prev) => ({ ...prev, [id]: session.databases }));
      }
      void ensureDatabases(session);
    }
  }

  function toggleDatabase(session: ConnectionInfo, database: string) {
    const key = `${session.session_id}|${database}`;
    const open = !expandedDatabases[key];
    setExpandedDatabases((prev) => ({ ...prev, [key]: open }));
    if (open) {
      void ensureSchemas(session, database);
      const defaultSchema =
        session.driver === "sqlite"
          ? "main"
          : session.driver === "mysql"
            ? database
            : schemas[key]?.[0] ?? "public";
      onOpenObjects?.(session, database, defaultSchema, "table");
    }
  }

  function toggleSchema(session: ConnectionInfo, database: string, schema: string) {
    const key = `${session.session_id}|${database}|${schema}`;
    const open = !expandedSchemas[key];
    setExpandedSchemas((prev) => ({ ...prev, [key]: open }));
    if (open) void loadObjects(session, database, schema);
  }

  async function toggleTableNode(
    session: ConnectionInfo,
    database: string,
    schema: string,
    tableName: string,
  ) {
    const key = `${session.session_id}|${database}|${schema}|tbl|${tableName}`;
    const nextOpen = !expandedTables[key];
    setExpandedTables((prev) => ({ ...prev, [key]: nextOpen }));
    if (nextOpen && !tableSchemas[key]) {
      try {
        const info = await api.getTableSchema(
          session.session_id,
          database,
          schema,
          tableName,
        );
        setTableSchemas((prev) => ({ ...prev, [key]: info }));
      } catch {
        // ignore schema fetch error in sidebar preview
      }
    }
  }

  function refreshAll() {
    setDatabases({});
    setSchemas({});
    setObjects({});
    setErrors({});
    for (const session of sessions) {
      if (expandedSessions[session.session_id]) {
        void ensureDatabases(session);
      }
    }
    notify("info", "Metadata caches cleared");
  }

  useEffect(() => {
    if (prevRefreshTokenRef.current === refreshToken) return;
    prevRefreshTokenRef.current = refreshToken;
    for (const [key, isOpen] of Object.entries(expandedSchemas)) {
      if (!isOpen) continue;
      const [sid, db, sc] = key.split("|");
      const session = sessions.find((s) => s.session_id === sid);
      if (session && db !== undefined && sc !== undefined) {
        void loadObjects(session, db, sc);
      }
    }
  }, [refreshToken]); // eslint-disable-line react-hooks/exhaustive-deps

  function buildCreateTableDdl(): string {
    if (!createTarget) return "";
    const drv = createTarget.session.driver;
    const tbl = quoteTable(
      drv,
      createTarget.schema,
      newTableName.trim() || "new_table",
    );
    const pkCols = newCols.filter((c) => c.pk && c.name.trim());
    const colLines = newCols
      .filter((c) => c.name.trim())
      .map((c) => {
        const parts = [quoteIdent(drv, c.name.trim()), c.type.trim() || "TEXT"];
        if (!c.nullable && !c.pk) parts.push("NOT NULL");
        return `  ${parts.join(" ")}`;
      });
    if (pkCols.length > 0) {
      colLines.push(
        `  PRIMARY KEY (${pkCols.map((c) => quoteIdent(drv, c.name.trim())).join(", ")})`,
      );
    }
    return `CREATE TABLE ${tbl} (\n${colLines.join(",\n")}\n)`;
  }

  async function submitCreateTable() {
    if (!createTarget) return;
    if (!newTableName.trim()) {
      notify("error", "Table name is required.");
      return;
    }
    const ddl = buildCreateTableDdl();
    setDdlBusy(true);
    try {
      await api.executeSql(
        createTarget.session.session_id,
        createTarget.database,
        ddl,
        1,
      );
      await loadObjects(
        createTarget.session,
        createTarget.database,
        createTarget.schema,
      );
      onSchemaChanged?.();
      notify("success", `Table '${newTableName.trim()}' created.`);
      setCreateTarget(null);
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setDdlBusy(false);
    }
  }

  function buildRenameSql(): string {
    if (!renameTarget) return "";
    const drv = renameTarget.session.driver;
    const oldQualified = quoteTable(drv, renameTarget.schema, renameTarget.table);
    const nextName = quoteIdent(drv, renameNewName.trim() || renameTarget.table);
    return `ALTER TABLE ${oldQualified} RENAME TO ${nextName}`;
  }

  async function submitRenameTable() {
    if (!renameTarget) return;
    const next = renameNewName.trim();
    if (!next || next === renameTarget.table) {
      notify("error", "Enter a different table name.");
      return;
    }
    const sql = buildRenameSql();
    setDdlBusy(true);
    try {
      await api.executeSql(
        renameTarget.session.session_id,
        renameTarget.database,
        sql,
        1,
      );
      await loadObjects(
        renameTarget.session,
        renameTarget.database,
        renameTarget.schema,
      );
      onSchemaChanged?.();
      notify("success", `Renamed '${renameTarget.table}' to '${next}'.`);
      setRenameTarget(null);
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setDdlBusy(false);
    }
  }

  async function submitDropTable() {
    if (!dropTarget) return;
    const sql = `DROP TABLE ${quoteTable(dropTarget.session.driver, dropTarget.schema, dropTarget.table)}`;
    setDdlBusy(true);
    try {
      await api.executeSql(
        dropTarget.session.session_id,
        dropTarget.database,
        sql,
        1,
      );
      await loadObjects(
        dropTarget.session,
        dropTarget.database,
        dropTarget.schema,
      );
      onSchemaChanged?.();
      notify("info", `Dropped table '${dropTarget.table}'.`);
      setDropTarget(null);
    } catch (caught) {
      notify("error", errorMessage(caught));
      setDropTarget(null);
    } finally {
      setDdlBusy(false);
    }
  }

  async function refreshSessionDatabases(session: ConnectionInfo) {
    try {
      const list = await api.listDatabases(session.session_id);
      setDatabases((prev) => ({ ...prev, [session.session_id]: list }));
    } catch {
      // ignore refresh error
    }
  }

  async function executeObjectDdl(
    session: ConnectionInfo,
    database: string,
    schema: string,
    statements: string[],
    successMsg: string,
    onDone: () => void,
  ) {
    setDdlBusy(true);
    try {
      await api.applyStructurePlan(session.session_id, database, statements);
      await loadObjects(session, database, schema);
      onSchemaChanged?.();
      notify("success", successMsg);
      onDone();
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setDdlBusy(false);
    }
  }

  async function submitRenameGroup(newName: string) {
    if (!renameGroupTarget) return;
    setGroupBusy(true);
    try {
      const affected = profiles.filter(
        (p) => (p.group?.trim() || "Ungrouped") === renameGroupTarget,
      );
      for (const p of affected) {
        await api.saveProfile({ ...p, group: newName });
      }
      const nextGroups = customGroups.map((g) =>
        g === renameGroupTarget ? newName : g,
      );
      if (!nextGroups.includes(newName)) nextGroups.push(newName);
      setCustomGroups(nextGroups);
      saveWorkspaceGroups(nextGroups);
      setRenameGroupTarget(null);
      onProfilesChanged?.();
      notify("success", `Renamed group '${renameGroupTarget}' to '${newName}'.`);
    } catch (caught) {
      notify("error", errorMessage(caught));
    } finally {
      setGroupBusy(false);
    }
  }

  async function submitDeleteGroup() {
    if (!deleteGroupTarget) return;
    const targetGroup = deleteGroupTarget;
    suppressedGroupRef.current = targetGroup;
    setGroupBusy(true);
    try {
      const affected = profiles.filter(
        (p) => (p.group?.trim() || "Ungrouped") === targetGroup,
      );
      for (const p of affected) {
        await api.saveProfile({ ...p, group: null });
      }
      const nextGroups = customGroups.filter((g) => g !== targetGroup);
      setCustomGroups(nextGroups);
      saveWorkspaceGroups(nextGroups);
      setDeleteGroupTarget(null);
      onProfilesChanged?.();
      notify("info", `Deleted group '${targetGroup}'.`);
    } catch (caught) {
      suppressedGroupRef.current = null;
      notify("error", errorMessage(caught));
    } finally {
      setGroupBusy(false);
    }
  }

  function objectBadge(kind: ObjectKind): string {
    switch (kind) {
      case "view":
        return "VIEW";
      case "materialized_view":
        return "MVIEW";
      case "function":
        return "FN";
      case "procedure":
        return "PROC";
      case "trigger":
        return "TRG";
      case "sequence":
        return "SEQ";
      case "table":
        return "TBL";
    }
  }

  function renderSessionChildren(session: ConnectionInfo) {
    const dbs = databases[session.session_id] ?? session.databases;
    const sessionLoading = loading[session.session_id];
    const sessionError = errors[session.session_id];
    const sessionQueries = savedQueries.filter(
      (q) => q.profileId === session.profile_id,
    );
    const qFolderOpen = expandedQueryFolders[session.session_id] ?? true;
    const canPaste =
      Boolean(queryClipboard) && queryClipboard?.sourceDriver === session.driver;

    return (
      <div className="tree-children">
        <div>
          <div className="tree-row">
            <button
              className="tree-node"
              title={`Saved queries (${sessionQueries.length}) - click to expand/collapse`}
              onClick={() =>
                setExpandedQueryFolders((prev) => ({
                  ...prev,
                  [session.session_id]: !qFolderOpen,
                }))
              }
            >
              <span className="icon">
                {qFolderOpen ? (
                  <IconChevronDown size={12} />
                ) : (
                  <IconChevronRight size={12} />
                )}
              </span>
              <span className="icon">
                <IconTerminal size={13} />
              </span>
              <span className="label truncate">
                Queries ({sessionQueries.length})
              </span>
            </button>
            <div className="tree-row-actions">
              {sessionQueries.length > 0 ? (
                <button
                  className="mini-icon"
                  title="Copy selected (or all) queries"
                  aria-label="Copy queries"
                  onClick={(event) => {
                    event.stopPropagation();
                    const picked = sessionQueries.filter((q) =>
                      selectedQueryIds.has(q.id),
                    );
                    const toCopy = picked.length > 0 ? picked : sessionQueries;
                    onCopyQueries({
                      sourceDriver: session.driver,
                      sourceProfileName: session.name,
                      queries: toCopy.map((q) => ({
                        name: q.name,
                        sql: q.sql,
                        database: q.database,
                      })),
                    });
                  }}
                >
                  C
                </button>
              ) : null}
              {queryClipboard ? (
                <button
                  className="mini-icon"
                  style={{
                    opacity: canPaste ? 1 : 0.45,
                    color: canPaste ? "var(--accent)" : "var(--text-faint)",
                  }}
                  title={
                    canPaste
                      ? `Paste ${queryClipboard.queries.length} ${queryClipboard.sourceDriver.toUpperCase()} query(s)`
                      : `Incompatible: clipboard has ${queryClipboard.sourceDriver.toUpperCase()} queries`
                  }
                  aria-label="Paste queries"
                  onClick={(event) => {
                    event.stopPropagation();
                    const targetProfile = profiles.find(
                      (p) => p.id === session.profile_id,
                    );
                    if (targetProfile) {
                      onPasteQueries(targetProfile, session.current_database);
                    }
                  }}
                >
                  P
                </button>
              ) : null}
            </div>
          </div>
          {qFolderOpen ? (
            <div className="tree-children">
              {sessionQueries.length === 0 ? (
                <div className="tree-loading">
                  No saved queries yet.
                </div>
              ) : (
                sessionQueries.map((q) => (
                  <div key={q.id} className="tree-row">
                    <button
                      className="tree-node"
                      onClick={() => onOpenSavedQuery(session, q)}
                      title={`${q.name} (${q.database || "default"})`}
                    >
                      <input
                        type="checkbox"
                        checked={selectedQueryIds.has(q.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() =>
                          setSelectedQueryIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(q.id)) next.delete(q.id);
                            else next.add(q.id);
                            return next;
                          })
                        }
                        aria-label={`Select query ${q.name}`}
                      />
                      <span className="label truncate">{q.name}</span>
                    </button>
                    <div className="tree-row-actions">
                      <button
                        className="mini-icon"
                        title={`Delete ${q.name}`}
                        aria-label={`Delete ${q.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setDeleteQueryTarget({ id: q.id, name: q.name });
                        }}
                      >
                        <IconTrash size={11} />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : null}
        </div>
        {sessionLoading ? (
          <div className="tree-loading">Loading databases…</div>
        ) : null}
        {sessionError ? <div className="tree-error">{sessionError}</div> : null}
        {dbs.map((database) => {
          const dbKey = `${session.session_id}|${database}`;
          const dbOpen = expandedDatabases[dbKey] ?? false;
          const dbSchemas = schemas[dbKey];
          return (
            <div key={dbKey}>
              <div className="tree-row">
                <button
                  className={`tree-node ${dbOpen ? "is-open" : "is-closed"}`}
                  title={`Database ${database} (${dbOpen ? "open" : "closed"}) - use the open/close icon on the right`}
                  onClick={(event) => event.preventDefault()}
                >
                  <span className="icon">
                    {dbOpen ? (
                      <IconChevronDown size={12} />
                    ) : (
                      <IconChevronRight size={12} />
                    )}
                  </span>
                  <span className={`icon ${dbOpen ? "tree-icon-open" : "tree-icon-closed"}`}>
                    <IconDatabase size={13} />
                  </span>
                  <span className="label truncate">{database}</span>
                </button>
                <div className="tree-row-actions">
                  <button
                    className="mini-icon"
                    title={dbOpen ? `Close database ${database}` : `Open database ${database}`}
                    aria-label={dbOpen ? `Close database ${database}` : `Open database ${database}`}
                    style={{ color: dbOpen ? "var(--ok)" : "var(--text-faint)" }}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleDatabase(session, database);
                    }}
                  >
                    {dbOpen ? <IconDatabaseClose size={13} /> : <IconDatabaseOpen size={13} />}
                  </button>
                  {session.driver !== "sqlite" ? (
                    <span className="tree-row-actions-secondary">
                      <button
                        className="mini-icon"
                        title={`Drop database ${database}`}
                        aria-label={`Drop database ${database}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setDropDbTarget({ session, database });
                        }}
                      >
                        <IconTrash size={11} />
                      </button>
                    </span>
                  ) : null}
                </div>
              </div>
              {dbOpen ? (
                <div className="tree-children">
                  {loading[dbKey] ? (
                    <div className="tree-loading">Loading schemas…</div>
                  ) : null}
                  {errors[dbKey] ? (
                    <div className="tree-error">{errors[dbKey]}</div>
                  ) : null}
                  {(dbSchemas ?? []).map((schema) => {
                    const schemaKey = `${dbKey}|${schema}`;
                    const schemaOpen = expandedSchemas[schemaKey] ?? false;
                    const list = objects[schemaKey];
                    const showSchemaRow =
                      (dbSchemas?.length ?? 0) > 1 ||
                      session.driver === "postgres";
                    return (
                      <div key={schemaKey}>
                        {showSchemaRow ? (
                          <div className="tree-row">
                          <button
                            className="tree-node"
                            style={{ paddingLeft: 40 }}
                            onClick={() =>
                              showSchemaRow
                                ? toggleSchema(session, database, schema)
                                : onOpenObjects
                                  ? onOpenObjects(session, database, schema, "table")
                                  : onOpenQuery(session, database)
                            }
                            title={
                              showSchemaRow
                                ? `Schema ${schema}`
                                : `Database ${database}`
                            }
                          >
                            {showSchemaRow ? (
                              <span className="icon">
                                {schemaOpen ? (
                                  <IconChevronDown size={12} />
                                ) : (
                                  <IconChevronRight size={12} />
                                )}
                              </span>
                            ) : null}
                            <span className="icon">
                              <IconSchema size={13} />
                            </span>
                            <span className="label truncate">{schema}</span>
                            {list ? (
                              <span className="count">
                                {
                                  list.filter(
                                    (object) =>
                                      object.kind === "table" ||
                                      object.kind === "view",
                                  ).length
                                }
                              </span>
                            ) : null}
                          </button>
                          <div className="tree-row-actions">
                            <button
                              className="mini-icon"
                              title="Create table"
                              aria-label="Create table"
                              onClick={(event) => {
                                event.stopPropagation();
                                setNewTableName("");
                                setNewCols([
                                  { name: "id", type: "INTEGER", pk: true, nullable: false },
                                  { name: "name", type: "TEXT", pk: false, nullable: false },
                                ]);
                                setCreateTarget({ session, database, schema });
                              }}
                            >
                              +T
                            </button>
                            <button
                              className="mini-icon"
                              title="Create view"
                              aria-label="Create view"
                              onClick={(event) => {
                                event.stopPropagation();
                                setViewModal({
                                  mode: "create",
                                  session,
                                  database,
                                  schema,
                                });
                              }}
                            >
                              +V
                            </button>
                            <button
                              className="mini-icon"
                              title="Create trigger"
                              aria-label="Create trigger"
                              onClick={(event) => {
                                event.stopPropagation();
                                setTriggerModal({
                                  session,
                                  database,
                                  schema,
                                  tables: (list ?? [])
                                    .filter((o) => o.kind === "table")
                                    .map((o) => o.name),
                                });
                              }}
                            >
                              +Tr
                            </button>
                            {session.driver !== "sqlite" ? (
                              <button
                                className="mini-icon"
                                title="Create function or procedure"
                                aria-label="Create function or procedure"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setRoutineModal({
                                    session,
                                    database,
                                    schema,
                                  });
                                }}
                              >
                                +Fn
                              </button>
                            ) : null}
                            {session.driver === "postgres" ? (
                              <button
                                className="mini-icon"
                                title="Create sequence"
                                aria-label="Create sequence"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setSequenceModal({
                                    session,
                                    database,
                                    schema,
                                  });
                                }}
                              >
                                +Sq
                              </button>
                            ) : null}
                          </div>
                        </div>
                        ) : null}
                        {!showSchemaRow || schemaOpen ? (
                          <div className={showSchemaRow ? "tree-children" : undefined}>
                            {loading[schemaKey] ? (
                              <div className="tree-loading">Loading objects…</div>
                            ) : null}
                            {errors[schemaKey] ? (
                              <div className="tree-error">{errors[schemaKey]}</div>
                            ) : null}
                            {(
                              [
                                {
                                  id: "table" as const,
                                  label: "Tables",
                                  items: (list ?? []).filter((o) => o.kind === "table"),
                                },
                                {
                                  id: "view" as const,
                                  label: "Views",
                                  items: (list ?? []).filter(
                                    (o) =>
                                      o.kind === "view" ||
                                      o.kind === "materialized_view",
                                  ),
                                },
                                ...(session.driver !== "sqlite"
                                  ? [
                                      {
                                        id: "function" as const,
                                        label: "Functions",
                                        items: (list ?? []).filter(
                                          (o) => o.kind === "function",
                                        ),
                                      },
                                      {
                                        id: "procedure" as const,
                                        label: "Procedures",
                                        items: (list ?? []).filter(
                                          (o) => o.kind === "procedure",
                                        ),
                                      },
                                    ]
                                  : []),
                                {
                                  id: "trigger" as const,
                                  label: "Triggers",
                                  items: (list ?? []).filter((o) => o.kind === "trigger"),
                                },
                                ...(session.driver === "postgres"
                                  ? [
                                      {
                                        id: "sequence" as const,
                                        label: "Sequences",
                                        items: (list ?? []).filter(
                                          (o) => o.kind === "sequence",
                                        ),
                                      },
                                    ]
                                  : []),
                              ] as const
                            ).map((cat) => {
                              const catKey = `${schemaKey}|cat|${cat.id}`;
                              const q = sidebarSearch.trim().toLowerCase();
                              const visibleItems = q
                                ? cat.items.filter((o) =>
                                    o.name.toLowerCase().includes(q),
                                  )
                                : cat.items;
                              const catOpen =
                                q.length > 0
                                  ? visibleItems.length > 0
                                  : expandedCategories[catKey] ?? cat.id === "table";
                              return (
                                <div key={catKey}>
                                  <div
                                    className="tree-row tree-cat-row"
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      setContextMenu({
                                        x: e.clientX,
                                        y: e.clientY,
                                        items: [
                                          {
                                            label: `Open ${cat.label} Browser`,
                                            onClick: () =>
                                              onOpenObjects?.(
                                                session,
                                                database,
                                                schema,
                                                cat.id,
                                              ),
                                          },
                                          ...(cat.id === "table"
                                            ? [
                                                {
                                                  label: "New Table",
                                                  onClick: () => {
                                                    setNewTableName("");
                                                    setNewCols([
                                                      { name: "id", type: "INTEGER", pk: true, nullable: false },
                                                      { name: "name", type: "TEXT", pk: false, nullable: false },
                                                    ]);
                                                    setCreateTarget({ session, database, schema });
                                                  },
                                                },
                                                {
                                                  label: "Import Wizard...",
                                                  onClick: () =>
                                                    onImportTable?.(session, database, schema),
                                                },
                                                {
                                                  label: "Reverse Tables to Model...",
                                                  onClick: () =>
                                                    onReverseToModel?.(session, database, schema),
                                                },
                                              ]
                                            : []),
                                          { separator: true },
                                          {
                                            label: "Refresh",
                                            onClick: () =>
                                              void loadObjects(session, database, schema),
                                          },
                                        ],
                                      });
                                    }}
                                  >
                                    <button
                                      className={`tree-node ${catOpen ? "is-open" : "is-closed"}`}
                                      title={`${cat.label} (${visibleItems.length}) - click to toggle and open Objects browser`}
                                      onClick={() => {
                                        setExpandedCategories((prev) => ({
                                          ...prev,
                                          [catKey]: !catOpen,
                                        }));
                                        onOpenObjects?.(
                                          session,
                                          database,
                                          schema,
                                          cat.id,
                                        );
                                      }}
                                    >
                                      <span className="icon">
                                        {catOpen ? (
                                          <IconChevronDown size={11} />
                                        ) : (
                                          <IconChevronRight size={11} />
                                        )}
                                      </span>
                                      <span
                                        className={`icon ${
                                          catOpen ? "tree-icon-active" : "tree-icon-closed"
                                        }`}
                                      >
                                        {cat.id === "table" ? (
                                          <IconTable size={12} />
                                        ) : cat.id === "view" ? (
                                          <IconView size={12} />
                                        ) : cat.id === "function" ||
                                          cat.id === "procedure" ||
                                          cat.id === "trigger" ? (
                                          <IconTerminal size={12} />
                                        ) : (
                                          <IconFolder size={12} />
                                        )}
                                      </span>
                                      <span className="label truncate">{cat.label}</span>
                                      <span className="count">{visibleItems.length}</span>
                                    </button>
                                    <div className="tree-row-actions">
                                      {cat.id === "table" ? (
                                        <button
                                          className="mini-icon"
                                          title="Create table"
                                          aria-label="Create table"
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            setNewTableName("");
                                            setNewCols([
                                              { name: "id", type: "INTEGER", pk: true, nullable: false },
                                              { name: "name", type: "TEXT", pk: false, nullable: false },
                                            ]);
                                            setCreateTarget({ session, database, schema });
                                          }}
                                        >
                                          <IconPlus size={11} />
                                        </button>
                                      ) : cat.id === "view" ? (
                                        <button
                                          className="mini-icon"
                                          title="Create view"
                                          aria-label="Create view"
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            setViewModal({
                                              mode: "create",
                                              session,
                                              database,
                                              schema,
                                            });
                                          }}
                                        >
                                          <IconPlus size={11} />
                                        </button>
                                      ) : cat.id === "function" || cat.id === "procedure" ? (
                                        <button
                                          className="mini-icon"
                                          title="Create function or procedure"
                                          aria-label="Create function or procedure"
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            setRoutineModal({ session, database, schema });
                                          }}
                                        >
                                          <IconPlus size={11} />
                                        </button>
                                      ) : cat.id === "trigger" ? (
                                        <button
                                          className="mini-icon"
                                          title="Create trigger"
                                          aria-label="Create trigger"
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            setTriggerModal({
                                              session,
                                              database,
                                              schema,
                                              tables: (list ?? [])
                                                .filter((o) => o.kind === "table")
                                                .map((o) => o.name),
                                            });
                                          }}
                                        >
                                          <IconPlus size={11} />
                                        </button>
                                      ) : cat.id === "sequence" ? (
                                        <button
                                          className="mini-icon"
                                          title="Create sequence"
                                          aria-label="Create sequence"
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            setSequenceModal({ session, database, schema });
                                          }}
                                        >
                                          <IconPlus size={11} />
                                        </button>
                                      ) : null}
                                    </div>
                                  </div>
                                  {catOpen ? (
                                    <div className="tree-children">
                                      {visibleItems.map((object) => {
                                        const isTable = object.kind === "table";
                                        const isView =
                                          object.kind === "view" ||
                                          object.kind === "materialized_view";
                                        const canOpenGrid = isTable || isView;
                                        const key = tableKey(
                                          session.session_id,
                                          database,
                                          schema,
                                          object.name,
                                        );
                                        const tableNodeKey = `${schemaKey}|tbl|${object.name}`;
                                        const tableExpanded =
                                          Boolean(expandedTables[tableNodeKey]);
                                        const tSchema = tableSchemas[tableNodeKey];
                                        const fieldsKey = `${tableNodeKey}|fields`;
                                        const indexesKey = `${tableNodeKey}|indexes`;
                                        const fieldsOpen = expandedTableSub[fieldsKey] ?? true;
                                        const indexesOpen = expandedTableSub[indexesKey] ?? false;
                                        return (
                                          <div
                                            key={`${key}-${object.kind}`}>
                                            <div
                                              className={`tree-row tree-row-with-chev${
                                                canOpenGrid && activeTableKey === key
                                                  ? " active"
                                                  : ""
                                              }`}
                                            onContextMenu={(e) => {
                                              e.preventDefault();
                                              setContextMenu({
                                                x: e.clientX,
                                                y: e.clientY,
                                                items: [
                                                  {
                                                    label: isTable
                                                      ? "Open Table"
                                                      : canOpenGrid
                                                        ? "Open View"
                                                        : "Open in Query",
                                                    onClick: () =>
                                                      canOpenGrid
                                                        ? onOpenTable(session, database, schema, object.name)
                                                        : onOpenQuery(session, database, undefined, object.name),
                                                  },
                                                  {
                                                    label: "Design Table",
                                                    disabled: !isTable,
                                                    onClick: () =>
                                                      onDesignTable?.(session, database, schema, object.name),
                                                  },
                                                  {
                                                    label: "New Table",
                                                    onClick: () => {
                                                      setNewTableName("");
                                                      setNewCols([
                                                        { name: "id", type: "INTEGER", pk: true, nullable: false },
                                                        { name: "name", type: "TEXT", pk: false, nullable: false },
                                                      ]);
                                                      setCreateTarget({ session, database, schema });
                                                    },
                                                  },
                                                  { separator: true },
                                                  {
                                                    label: "Rename",
                                                    disabled: !isTable,
                                                    onClick: () => {
                                                      setRenameNewName(object.name);
                                                      setRenameTarget({
                                                        session,
                                                        database,
                                                        schema,
                                                        table: object.name,
                                                      });
                                                    },
                                                  },
                                                  {
                                                    label: "Empty Table",
                                                    disabled: !isTable,
                                                    danger: true,
                                                    onClick: () =>
                                                      setMaintConfirm({
                                                        session,
                                                        database,
                                                        schema,
                                                        title: `Empty Table: ${object.name}`,
                                                        message: `Delete all rows from '${object.name}'? Structure will be kept.`,
                                                        statements: [emptyTableSql(session.driver, schema, object.name)],
                                                        confirmLabel: "Empty Table",
                                                        successMsg: `Emptied table '${object.name}'.`,
                                                      }),
                                                  },
                                                  {
                                                    label: "Truncate Table",
                                                    disabled: !isTable,
                                                    danger: true,
                                                    onClick: () =>
                                                      setMaintConfirm({
                                                        session,
                                                        database,
                                                        schema,
                                                        title: `Truncate Table: ${object.name}`,
                                                        message: `Truncate '${object.name}' and remove all rows immediately?`,
                                                        statements: [truncateTableSql(session.driver, schema, object.name)],
                                                        confirmLabel: "Truncate Table",
                                                        successMsg: `Truncated table '${object.name}'.`,
                                                      }),
                                                  },
                                                  {
                                                    label: "Duplicate Table (Structure Only)",
                                                    disabled: !isTable,
                                                    onClick: () => {
                                                      setDuplicateName(`${object.name}_copy`);
                                                      setDuplicateTarget({
                                                        session,
                                                        database,
                                                        schema,
                                                        table: object.name,
                                                        withData: false,
                                                      });
                                                    },
                                                  },
                                                  {
                                                    label: "Duplicate Table (Structure & Data)",
                                                    disabled: !isTable,
                                                    onClick: () => {
                                                      setDuplicateName(`${object.name}_copy`);
                                                      setDuplicateTarget({
                                                        session,
                                                        database,
                                                        schema,
                                                        table: object.name,
                                                        withData: true,
                                                      });
                                                    },
                                                  },
                                                  {
                                                    label: `Delete ${isTable ? "Table" : "Object"}`,
                                                    danger: true,
                                                    onClick: () =>
                                                      isTable
                                                        ? setDropTarget({ session, database, schema, table: object.name })
                                                        : setDropObjTarget({ session, database, schema, obj: object }),
                                                  },
                                                  { separator: true },
                                                  {
                                                    label: "Import Wizard...",
                                                    onClick: () =>
                                                      onImportTable?.(
                                                        session,
                                                        database,
                                                        schema,
                                                        isTable ? object.name : undefined,
                                                      ),
                                                  },
                                                  {
                                                    label: "Export Wizard...",
                                                    disabled: !canOpenGrid,
                                                    onClick: () =>
                                                      onExportTable?.(session, database, schema, object.name),
                                                  },
                                                  {
                                                    label: "Dump SQL File (Structure & Data)...",
                                                    disabled: !canOpenGrid,
                                                    onClick: () =>
                                                      onExportTable?.(session, database, schema, object.name, {
                                                        format: "sql",
                                                        structureOnly: false,
                                                      }),
                                                  },
                                                  {
                                                    label: "Dump SQL File (Structure Only)...",
                                                    disabled: !canOpenGrid,
                                                    onClick: () =>
                                                      onExportTable?.(session, database, schema, object.name, {
                                                        format: "sql",
                                                        structureOnly: true,
                                                      }),
                                                  },
                                                  { separator: true },
                                                  {
                                                    label: "Reverse Tables to Model...",
                                                    onClick: () => onReverseToModel?.(session, database, schema),
                                                  },
                                                  {
                                                    label: "Refresh",
                                                    onClick: () => void loadObjects(session, database, schema),
                                                  },
                                                ],
                                              });
                                            }}
                                          >
                                            {isTable || isView ? (
                                              <button
                                                type="button"
                                                className="tree-chev-btn"
                                                title="Show Fields & Indexes"
                                                aria-label={`Expand ${object.name}`}
                                                onClick={(event) => {
                                                  event.stopPropagation();
                                                  void toggleTableNode(
                                                    session,
                                                    database,
                                                    schema,
                                                    object.name,
                                                  );
                                                }}
                                              >
                                                {tableExpanded ? (
                                                  <IconChevronDown size={11} />
                                                ) : (
                                                  <IconChevronRight size={11} />
                                                )}
                                              </button>
                                            ) : (
                                              <span className="tree-chev-spacer" />
                                            )}
                                            <button
                                              className={`tree-node tree-node-after-chev ${
                                                (canOpenGrid && activeTableKey === key) || tableExpanded
                                                  ? "is-open"
                                                  : "is-closed"
                                              }`}
                                              onClick={() => {
                                                if (canOpenGrid) {
                                                  onOpenTable(
                                                    session,
                                                    database,
                                                    schema,
                                                    object.name,
                                                  );
                                                } else {
                                                  onOpenQuery(session, database, undefined, object.name);
                                                }
                                                onCloseMobile?.();
                                              }}
                                              title={`${schema}.${object.name} (${object.kind})`}
                                            >
                                              <span
                                                className={`icon ${
                                                  (canOpenGrid && activeTableKey === key) || tableExpanded
                                                    ? "tree-icon-active"
                                                    : "tree-icon-closed"
                                                }`}
                                              >
                                                {isView ? (
                                                  <IconView size={13} />
                                                ) : isTable ? (
                                                  <IconTable size={13} />
                                                ) : (
                                                  <IconTerminal size={12} />
                                                )}
                                              </span>
                                              <span className="label truncate">
                                                {object.name}
                                              </span>
                                              {!isTable ? (
                                                <span className="badge">
                                                  {objectBadge(object.kind)}
                                                </span>
                                              ) : null}
                                            </button>
                                            <div className="tree-row-actions">
                                              {isTable ? (
                                                <button
                                                  className="mini-icon"
                                                  title={`Rename ${object.name}`}
                                                  aria-label={`Rename ${object.name}`}
                                                  onClick={(event) => {
                                                    event.stopPropagation();
                                                    setRenameNewName(object.name);
                                                    setRenameTarget({
                                                      session,
                                                      database,
                                                      schema,
                                                      table: object.name,
                                                    });
                                                  }}
                                                >
                                                  <IconEdit size={11} />
                                                </button>
                                              ) : null}
                                              {object.kind === "view" ? (
                                                <button
                                                  className="mini-icon"
                                                  title={`Edit/Replace view ${object.name}`}
                                                  aria-label={`Edit view ${object.name}`}
                                                  onClick={(event) => {
                                                    event.stopPropagation();
                                                    setViewModal({
                                                      mode: "replace",
                                                      session,
                                                      database,
                                                      schema,
                                                      initialName: object.name,
                                                    });
                                                  }}
                                                >
                                                  <IconEdit size={11} />
                                                </button>
                                              ) : null}
                                              <button
                                                className="mini-icon"
                                                title={`Drop ${object.kind} ${object.name}`}
                                                aria-label={`Drop ${object.name}`}
                                                onClick={(event) => {
                                                  event.stopPropagation();
                                                  if (isTable) {
                                                    setDropTarget({
                                                      session,
                                                      database,
                                                      schema,
                                                      table: object.name,
                                                    });
                                                  } else {
                                                    setDropObjTarget({
                                                      session,
                                                      database,
                                                      schema,
                                                      obj: object,
                                                    });
                                                  }
                                                }}
                                              >
                                                <IconTrash size={11} />
                                              </button>
                                            </div>
                                            </div>

                                            {(isTable || isView) && tableExpanded ? (
                                              <div className="tree-children">
                                                {!tSchema ? (
                                                  <div className="tree-loading">Loading fields…</div>
                                                ) : (
                                                  <>
                                                    <div className="tree-row tree-cat-row">
                                                      <button
                                                        type="button"
                                                        className="tree-node"
                                                        title={`Fields (${tSchema.columns.length}) - click to expand/collapse`}
                                                        onClick={() =>
                                                          setExpandedTableSub((prev) => ({
                                                            ...prev,
                                                            [fieldsKey]: !fieldsOpen,
                                                          }))
                                                        }
                                                      >
                                                        <span className="icon">
                                                          {fieldsOpen ? (
                                                            <IconChevronDown size={10} />
                                                          ) : (
                                                            <IconChevronRight size={10} />
                                                          )}
                                                        </span>
                                                        <span className="icon">
                                                          <IconFolder size={11} />
                                                        </span>
                                                        <span className="label">Fields</span>
                                                        <span className="count">
                                                          {tSchema.columns.length}
                                                        </span>
                                                      </button>
                                                    </div>
                                                    {fieldsOpen ? (
                                                      <div className="tree-children">
                                                        {tSchema.columns.map((col) => (
                                                          <div
                                                            key={col.name}
                                                            className="tree-row"
                                                            title={`${col.name}: ${col.raw_type}${col.nullable ? "" : " NOT NULL"}`}
                                                          >
                                                            <div className="tree-node" style={{ height: 24 }}>
                                                              {col.is_primary_key ? (
                                                                <span className="pk-pill">PK</span>
                                                              ) : (
                                                                <span className="col-bullet">·</span>
                                                              )}
                                                              <span className="label truncate">
                                                                {col.name}
                                                              </span>
                                                              <span className="col-inline-type">
                                                                {col.raw_type}
                                                              </span>
                                                            </div>
                                                          </div>
                                                        ))}
                                                      </div>
                                                    ) : null}

                                                    {isTable ? (
                                                      <>
                                                        <div className="tree-row tree-cat-row">
                                                          <button
                                                            type="button"
                                                            className="tree-node"
                                                            title={`Indexes (${tSchema.indexes.length}) - click to expand/collapse`}
                                                            onClick={() =>
                                                              setExpandedTableSub((prev) => ({
                                                                ...prev,
                                                                [indexesKey]: !indexesOpen,
                                                              }))
                                                            }
                                                          >
                                                            <span className="icon">
                                                              {indexesOpen ? (
                                                                <IconChevronDown size={10} />
                                                              ) : (
                                                                <IconChevronRight size={10} />
                                                              )}
                                                            </span>
                                                            <span className="icon">
                                                              <IconFolder size={11} />
                                                            </span>
                                                            <span className="label">Indexes</span>
                                                            <span className="count">
                                                              {tSchema.indexes.length}
                                                            </span>
                                                          </button>
                                                        </div>
                                                        {indexesOpen ? (
                                                          <div className="tree-children">
                                                            {tSchema.indexes.length === 0 ? (
                                                              <div className="tree-loading">
                                                                No indexes
                                                              </div>
                                                            ) : (
                                                              tSchema.indexes.map((idx) => (
                                                                <div
                                                                  key={idx.name}
                                                                  className="tree-row"
                                                                  title={`${idx.name} (${idx.columns.join(", ")})`}
                                                                >
                                                                  <div className="tree-node" style={{ height: 24 }}>
                                                                    <span className="badge">
                                                                      {idx.unique ? "UQ" : "IDX"}
                                                                    </span>
                                                                    <span className="label truncate">
                                                                      {idx.name}
                                                                    </span>
                                                                  </div>
                                                                </div>
                                                              ))
                                                            )}
                                                          </div>
                                                        ) : null}
                                                      </>
                                                    ) : null}
                                                  </>
                                                )}
                                              </div>
                                            ) : null}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <aside
      className={`sidebar${mobileOpen ? " drawer-open" : ""}`}
      style={
        collapsed && !mobileOpen
          ? { display: "none" }
          : width && !mobileOpen
            ? { width }
            : undefined
      }
      aria-label="Connections and objects"
    >
      <div className="sidebar-head">
        <div className="sidebar-title">
          <IconPlug size={13} />
          Workspace
        </div>
        <div className="inline">
          <button
            className="btn sm ghost"
            style={{ height: 22, padding: "0 6px", fontSize: 11 }}
            onClick={() => {
              setNewGroupName("");
              setNewGroupOpen(true);
            }}
            title="Create workspace group"
          >
            + Group
          </button>
          <button
            className="mini-icon"
            onClick={refreshAll}
            title="Refresh metadata"
            aria-label="Refresh metadata"
          >
            <IconRefresh size={14} />
          </button>
          <button
            className="mini-icon"
            onClick={onNewProfile}
            title="New connection"
            aria-label="New connection"
          >
            <IconPlus size={15} />
          </button>
          {onToggleCollapse && !mobileOpen ? (
            <button
              className="mini-icon"
              onClick={onToggleCollapse}
              title="Hide sidebar (Cmd/Ctrl+B)"
              aria-label="Hide sidebar"
            >
              <IconSidebar size={14} />
            </button>
          ) : null}
          {mobileOpen && onCloseMobile ? (
            <button
              className="mini-icon"
              onClick={onCloseMobile}
              title="Close sidebar"
              aria-label="Close sidebar"
            >
              <IconX size={13} />
            </button>
          ) : null}
        </div>
      </div>

      <div className="sidebar-body">
        {groupedProfiles.length === 0 && sessions.length === 0 ? (
          <div className="sidebar-hint">
            No workspace groups or connections yet. Create a group or click{" "}
            <span className="mono">New connection</span>.
          </div>
        ) : null}

        {groupedProfiles.map(([groupName, groupItems]) => {
          const q = sidebarSearch.trim().toLowerCase();
          const visibleProfiles = q
            ? groupItems.filter((p) => {
                if (p.name.toLowerCase().includes(q)) return true;
                const s = sessions.find((item) => item.profile_id === p.id);
                if (!s) return false;
                const sDbs = databases[s.session_id] ?? s.databases;
                if (sDbs.some((d) => d.toLowerCase().includes(q))) return true;
                return Object.entries(objects).some(
                  ([key, list]) =>
                    key.startsWith(`${s.session_id}|`) &&
                    list.some((o) => o.name.toLowerCase().includes(q)),
                );
              })
            : groupItems;
          if (q && visibleProfiles.length === 0) return null;
          const collapsed = collapsedGroups[groupName] ?? false;

          return (
            <div key={groupName} style={{ marginBottom: 4 }}>
              <div className="tree-row">
                <button
                  className={`tree-node ${!collapsed ? "is-open" : "is-closed"}`}
                  style={{ fontSize: 11.5 }}
                  aria-expanded={!collapsed}
                  title={`Workspace group '${groupName}' (${groupItems.length} connections) - click to expand/collapse`}
                  onClick={() =>
                    setCollapsedGroups((prev) => ({
                      ...prev,
                      [groupName]: !collapsed,
                    }))
                  }
                >
                  <span className="icon">
                    {collapsed ? (
                      <IconChevronRight size={11} />
                    ) : (
                      <IconChevronDown size={11} />
                    )}
                  </span>
                  <span className={`icon ${!collapsed ? "tree-icon-active" : "tree-icon-closed"}`}>
                    <IconFolder size={12} />
                  </span>
                  <span className="label truncate">{groupName}</span>
                  <span className="count">{groupItems.length}</span>
                </button>
                {groupName !== "Ungrouped" ? (
                  <div className="tree-row-actions">
                    <button
                      className="mini-icon"
                      title={`Rename group ${groupName}`}
                      aria-label={`Rename group ${groupName}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRenameGroupTarget(groupName);
                      }}
                    >
                      <IconEdit size={11} />
                    </button>
                    <button
                      className="mini-icon"
                      title={`Delete group ${groupName}`}
                      aria-label={`Delete group ${groupName}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setDeleteGroupTarget(groupName);
                      }}
                    >
                      <IconTrash size={11} />
                    </button>
                  </div>
                ) : null}
              </div>

              {!collapsed ? (
                <div className="tree-children">
                  {visibleProfiles.map((profile) => {
                    const session =
                      sessions.find((item) => item.profile_id === profile.id) ?? null;
                    const connected = Boolean(session);
                    const isOpen = session
                      ? expandedSessions[session.session_id] ?? false
                      : false;

                    return (
                      <div key={profile.id}>
                        <div
                          className={`tree-row${
                            session && activeSessionId === session.session_id ? " active" : ""
                          }`}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setContextMenu({
                              x: e.clientX,
                              y: e.clientY,
                              items: [
                                {
                                  label: session ? "Close Connection" : "Open Connection",
                                  onClick: () =>
                                    session ? onDisconnect(session) : onConnect(profile),
                                },
                                ...(session
                                  ? [
                                      {
                                        label: "New Query",
                                        onClick: () =>
                                          onOpenQuery(session, session.current_database),
                                      },
                                      ...(session.driver !== "sqlite"
                                        ? [
                                            {
                                              label: "Create Database...",
                                              onClick: () => setCreateDbSession(session),
                                            },
                                          ]
                                        : []),
                                      {
                                        label: "Refresh",
                                        onClick: () => void ensureDatabases(session),
                                      },
                                    ]
                                  : []),
                                { separator: true },
                                {
                                  label: "Edit Connection...",
                                  onClick: () => onEditProfile(profile),
                                },
                                {
                                  label: "Set Workspace Group...",
                                  onClick: () => {
                                    setMoveGroupTarget(profile);
                                    setMoveGroupValue(profile.group ?? "");
                                  },
                                },
                                {
                                  label: "Delete Connection",
                                  danger: true,
                                  disabled: connected,
                                  onClick: () => {
                                    const grp = profile.group?.trim();
                                    if (
                                      grp &&
                                      grp !== "Ungrouped" &&
                                      !customGroups.includes(grp)
                                    ) {
                                      const next = [...customGroups, grp];
                                      setCustomGroups(next);
                                      saveWorkspaceGroups(next);
                                    }
                                    onDeleteProfile(profile);
                                  },
                                },
                              ],
                            });
                          }}
                        >
                          <button
                            className={`tree-node session ${connected ? "is-open" : "is-closed"}`}
                            onClick={() => {
                              if (session) toggleSession(session);
                            }}
                            onDoubleClick={() => {
                              if (!session) onConnect(profile);
                            }}
                            title={
                              session
                                ? `${profile.name}: ${session.server_version}${
                                    session.via_ssh ? " (SSH tunnel)" : ""
                                  }`
                                : `${profile.name} (${driverShort[profile.driver]}, ${
                                    profile.driver === "sqlite"
                                      ? profile.database
                                      : `${profile.host}:${profile.port}`
                                  }) - Double-click to connect`
                            }
                          >
                            <span className="icon">
                              {isOpen ? (
                                <IconChevronDown size={12} />
                              ) : (
                                <IconChevronRight size={12} />
                              )}
                            </span>
                            <span
                              className={
                                connected ? "conn-dot-active" : "conn-dot-closed"
                              }
                              title={
                                connected
                                  ? isOpen || activeSessionId === session?.session_id
                                    ? "Connected & Open"
                                    : "Connected"
                                  : "Closed (Disconnected)"
                              }
                            />
                            <span className="label truncate">{profile.name}</span>
                            {session?.via_ssh ? (
                              <span className="badge" title="Connected via SSH tunnel">
                                SSH
                              </span>
                            ) : null}
                            {connected ? (
                              <>
                                <span
                                  className="conn-status-connected"
                                  title="Connected to server"
                                >
                                  Connected
                                </span>
                                {isOpen || activeSessionId === session?.session_id ? (
                                  <span
                                    className="conn-status-open"
                                    title="Connection tree is open"
                                  >
                                    Open
                                  </span>
                                ) : null}
                              </>
                            ) : (
                              <span className="sub">{driverShort[profile.driver]}</span>
                            )}
                          </button>
                          <div className="tree-row-actions">
                            <button
                              className="mini-icon"
                              title={connected ? "Disconnect" : "Connect"}
                              aria-label={connected ? "Disconnect" : "Connect"}
                              style={{
                                color: connected ? "var(--danger)" : "var(--accent)",
                              }}
                              onClick={(event) => {
                                event.stopPropagation();
                                if (session) onDisconnect(session);
                                else onConnect(profile);
                              }}
                            >
                              {connected ? <IconUnplug size={13} /> : <IconPlug size={13} />}
                            </button>
                            <span className="tree-row-actions-secondary">
                            {savedQueries.some((sq) => sq.profileId === profile.id) ? (
                              <button
                                className="mini-icon"
                                title="Copy saved queries from this connection"
                                aria-label="Copy saved queries"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  const list = savedQueries.filter(
                                    (sq) => sq.profileId === profile.id,
                                  );
                                  onCopyQueries({
                                    sourceDriver: profile.driver,
                                    sourceProfileName: profile.name,
                                    queries: list.map((sq) => ({
                                      name: sq.name,
                                      sql: sq.sql,
                                      database: sq.database,
                                    })),
                                  });
                                }}
                              >
                                C
                              </button>
                            ) : null}
                            {queryClipboard &&
                            queryClipboard.sourceDriver === profile.driver ? (
                              <button
                                className="mini-icon"
                                title={`Paste ${queryClipboard.queries.length} ${queryClipboard.sourceDriver.toUpperCase()} query(s) here`}
                                aria-label="Paste saved queries"
                                style={{ color: "var(--accent)" }}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onPasteQueries(profile, profile.database);
                                }}
                              >
                                P
                              </button>
                            ) : null}
                            {session && session.driver !== "sqlite" ? (
                              <button
                                className="mini-icon"
                                title="Create database"
                                aria-label="Create database"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setCreateDbSession(session);
                                }}
                              >
                                <IconPlus size={12} />
                              </button>
                            ) : null}
                            <button
                              className="mini-icon"
                              title="Set workspace group"
                              aria-label="Set workspace group"
                              onClick={(event) => {
                                event.stopPropagation();
                                setMoveGroupTarget(profile);
                                setMoveGroupValue(profile.group ?? "");
                              }}
                            >
                              <IconFolder size={12} />
                            </button>
                            <button
                              className="mini-icon"
                              title="Edit connection"
                              aria-label="Edit connection"
                              onClick={(event) => {
                                event.stopPropagation();
                                onEditProfile(profile);
                              }}
                            >
                              <IconEdit size={13} />
                            </button>
                            <button
                              className="mini-icon"
                              disabled={connected}
                              style={{ opacity: connected ? 0.35 : 1 }}
                              title={
                                connected
                                  ? "Disconnect first before deleting"
                                  : "Delete connection"
                              }
                              aria-label="Delete connection"
                              onClick={(event) => {
                                event.stopPropagation();
                                const grp = profile.group?.trim();
                                if (
                                  grp &&
                                  grp !== "Ungrouped" &&
                                  !customGroups.includes(grp)
                                ) {
                                  const next = [...customGroups, grp];
                                  setCustomGroups(next);
                                  saveWorkspaceGroups(next);
                                }
                                onDeleteProfile(profile);
                              }}
                            >
                              <IconTrash size={13} />
                            </button>
                            </span>
                          </div>
                        </div>
                        {session && isOpen ? renderSessionChildren(session) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}

        {sessions
          .filter((s) => !profiles.some((p) => p.id === s.profile_id))
          .map((session) => {
            const isOpen = expandedSessions[session.session_id] ?? false;
            return (
              <div key={session.session_id}>
                <div
                  className={`tree-row${
                    activeSessionId === session.session_id ? " active" : ""
                  }`}
                >
                  <button
                    className="tree-node session is-open"
                    title={`${session.name} (Connected) - click to toggle`}
                    onClick={() => toggleSession(session)}
                  >
                    <span className="icon">
                      {isOpen ? (
                        <IconChevronDown size={12} />
                      ) : (
                        <IconChevronRight size={12} />
                      )}
                    </span>
                    <span className="conn-dot-active" title="Connected" />
                    <span className="label truncate">{session.name}</span>
                    <span className="conn-status-connected" title="Connected to server">
                      Connected
                    </span>
                    {isOpen ? (
                      <span className="conn-status-open" title="Connection tree is open">
                        Open
                      </span>
                    ) : null}
                  </button>
                  <div className="tree-row-actions">
                    <button
                      className="mini-icon"
                      title="Disconnect"
                      aria-label="Disconnect"
                      style={{ color: "var(--danger)" }}
                      onClick={() => onDisconnect(session)}
                    >
                      <IconUnplug size={13} />
                    </button>
                  </div>
                </div>
                {isOpen ? renderSessionChildren(session) : null}
              </div>
            );
          })}
      </div>

      <div className="sidebar-foot" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <input
          className="sidebar-search"
          placeholder="Search connections or objects…"
          value={sidebarSearch}
          onChange={(e) => setSidebarSearch(e.target.value)}
          aria-label="Search connections or objects"
        />
        <button
          className="btn primary"
          style={{ width: "100%" }}
          onClick={onNewProfile}
          title="Create a new database connection"
        >
          <IconPlus size={14} /> New connection
        </button>
      </div>

      {createTarget ? (
        <Modal
          title={`Create Table (${createTarget.database})`}
          wide
          onClose={() => {
            if (!ddlBusy) setCreateTarget(null);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setCreateTarget(null)}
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

      {renameTarget ? (
        <Modal
          title={`Confirm Rename Table: ${renameTarget.table}`}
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
                onClick={() => void submitRenameTable()}
                disabled={ddlBusy}
              >
                {ddlBusy ? "Renaming…" : "Confirm Rename"}
              </button>
            </>
          }
        >
          <div className="row-gap">
            <Notice kind="info">
              Renaming a table directly updates the database schema. Verify dependent queries or views before confirming.
            </Notice>
            <label style={{ fontSize: 12 }}>
              New Table Name
              <input
                className="input"
                style={{ width: "100%", marginTop: 4 }}
                value={renameNewName}
                onChange={(e) => setRenameNewName(e.target.value)}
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
              {buildRenameSql()}
            </pre>
          </div>
        </Modal>
      ) : null}

      {dropTarget ? (
        <ConfirmDialog
          title={`Confirm Drop Table: ${dropTarget.table}`}
          message={`Permanently drop table '${dropTarget.table}' and all of its rows from '${dropTarget.database}'? This action cannot be undone.`}
          sqlPreview={[
            `DROP TABLE ${quoteTable(dropTarget.session.driver, dropTarget.schema, dropTarget.table)}`,
          ]}
          confirmLabel="Drop Table"
          danger={true}
          busy={ddlBusy}
          onConfirm={() => void submitDropTable()}
          onCancel={() => setDropTarget(null)}
        />
      ) : null}

      {newGroupOpen ? (
        <Modal
          title="New Workspace Group"
          onClose={() => setNewGroupOpen(false)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setNewGroupOpen(false)}>
                Cancel
              </button>
              <button className="btn primary" onClick={addGroup}>
                Create Group
              </button>
            </>
          }
        >
          <label style={{ fontSize: 12 }}>
            Group Name
            <input
              className="input"
              style={{ width: "100%", marginTop: 4 }}
              placeholder="e.g. Production, Staging, Local"
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") addGroup();
              }}
              autoFocus
            />
          </label>
        </Modal>
      ) : null}

      {moveGroupTarget ? (
        <Modal
          title={`Set Group: ${moveGroupTarget.name}`}
          onClose={() => {
            if (!groupBusy) setMoveGroupTarget(null);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setMoveGroupTarget(null)}
                disabled={groupBusy}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void saveMovedGroup()}
                disabled={groupBusy}
              >
                {groupBusy ? "Saving…" : "Save Group"}
              </button>
            </>
          }
        >
          <div className="row-gap">
            {allGroupNames.length > 0 ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                <button
                  className={`btn sm${moveGroupValue === "" ? " primary" : ""}`}
                  onClick={() => setMoveGroupValue("")}
                >
                  Ungrouped
                </button>
                {allGroupNames.map((g) => (
                  <button
                    key={g}
                    className={`btn sm${moveGroupValue === g ? " primary" : ""}`}
                    onClick={() => setMoveGroupValue(g)}
                  >
                    {g}
                  </button>
                ))}
              </div>
            ) : null}
            <label style={{ fontSize: 12 }}>
              Or enter a group name (leave empty for Ungrouped)
              <input
                className="input"
                style={{ width: "100%", marginTop: 4 }}
                placeholder="Group name"
                value={moveGroupValue}
                onChange={(e) => setMoveGroupValue(e.target.value)}
              />
            </label>
          </div>
        </Modal>
      ) : null}

      {renameGroupTarget ? (
        <RenameGroupModal
          oldName={renameGroupTarget}
          busy={groupBusy}
          onSubmit={(next) => void submitRenameGroup(next)}
          onClose={() => setRenameGroupTarget(null)}
        />
      ) : null}

      {deleteQueryTarget ? (
        <ConfirmDialog
          title={`Delete Saved Query: ${deleteQueryTarget.name}`}
          message={`Delete saved query '${deleteQueryTarget.name}'? This cannot be undone.`}
          confirmLabel="Delete Query"
          danger
          onConfirm={() => {
            onDeleteSavedQuery(deleteQueryTarget.id);
            setDeleteQueryTarget(null);
          }}
          onCancel={() => setDeleteQueryTarget(null)}
        />
      ) : null}

      {deleteGroupTarget ? (
        <ConfirmDialog
          title={`Delete Workspace Group: ${deleteGroupTarget}`}
          message={`Delete workspace group '${deleteGroupTarget}'? Connections inside it will not be deleted; they will be moved to Ungrouped.`}
          confirmLabel="Delete Group"
          danger
          busy={groupBusy}
          onConfirm={() => void submitDeleteGroup()}
          onCancel={() => setDeleteGroupTarget(null)}
        />
      ) : null}

      {createDbSession ? (
        <CreateDatabaseModal
          driver={createDbSession.driver}
          busy={ddlBusy}
          onSubmit={(sql, dbName) => {
            void (async () => {
              setDdlBusy(true);
              try {
                await api.executeSql(
                  createDbSession.session_id,
                  createDbSession.current_database,
                  sql,
                  1,
                );
                await refreshSessionDatabases(createDbSession);
                onSchemaChanged?.();
                notify("success", `Database '${dbName}' created.`);
                setCreateDbSession(null);
              } catch (caught) {
                notify("error", errorMessage(caught));
              } finally {
                setDdlBusy(false);
              }
            })();
          }}
          onClose={() => setCreateDbSession(null)}
        />
      ) : null}

      {dropDbTarget ? (
        <ConfirmDialog
          title={`Confirm Drop Database: ${dropDbTarget.database}`}
          message={`Permanently drop database '${dropDbTarget.database}' and all of its objects? This cannot be undone.`}
          sqlPreview={[
            dropDatabaseSql(dropDbTarget.session.driver, dropDbTarget.database),
          ]}
          confirmLabel="Drop Database"
          danger
          busy={ddlBusy}
          onConfirm={() => {
            void (async () => {
              setDdlBusy(true);
              try {
                await api.executeSql(
                  dropDbTarget.session.session_id,
                  dropDbTarget.session.current_database,
                  dropDatabaseSql(dropDbTarget.session.driver, dropDbTarget.database),
                  1,
                );
                await refreshSessionDatabases(dropDbTarget.session);
                onSchemaChanged?.();
                notify("info", `Dropped database '${dropDbTarget.database}'.`);
                setDropDbTarget(null);
              } catch (caught) {
                notify("error", errorMessage(caught));
                setDropDbTarget(null);
              } finally {
                setDdlBusy(false);
              }
            })();
          }}
          onCancel={() => setDropDbTarget(null)}
        />
      ) : null}

      {viewModal ? (
        <ViewCrudModal
          mode={viewModal.mode}
          driver={viewModal.session.driver}
          schema={viewModal.schema}
          initialName={viewModal.initialName}
          busy={ddlBusy}
          onSubmit={(stmts, viewName) =>
            void executeObjectDdl(
              viewModal.session,
              viewModal.database,
              viewModal.schema,
              stmts,
              `${viewModal.mode === "replace" ? "Replaced" : "Created"} view '${viewName}'.`,
              () => setViewModal(null),
            )
          }
          onClose={() => setViewModal(null)}
        />
      ) : null}

      {routineModal ? (
        <RoutineCrudModal
          driver={routineModal.session.driver}
          schema={routineModal.schema}
          busy={ddlBusy}
          onSubmit={(sql, name, kind) =>
            void executeObjectDdl(
              routineModal.session,
              routineModal.database,
              routineModal.schema,
              [sql],
              `Created ${kind} '${name}'.`,
              () => setRoutineModal(null),
            )
          }
          onClose={() => setRoutineModal(null)}
        />
      ) : null}

      {triggerModal ? (
        <TriggerCrudModal
          driver={triggerModal.session.driver}
          schema={triggerModal.schema}
          tables={triggerModal.tables}
          busy={ddlBusy}
          onSubmit={(sql, name) =>
            void executeObjectDdl(
              triggerModal.session,
              triggerModal.database,
              triggerModal.schema,
              [sql],
              `Created trigger '${name}'.`,
              () => setTriggerModal(null),
            )
          }
          onClose={() => setTriggerModal(null)}
        />
      ) : null}

      {sequenceModal ? (
        <CreateSequenceModal
          driver={sequenceModal.session.driver}
          schema={sequenceModal.schema}
          busy={ddlBusy}
          onSubmit={(sql, name) =>
            void executeObjectDdl(
              sequenceModal.session,
              sequenceModal.database,
              sequenceModal.schema,
              [sql],
              `Created sequence '${name}'.`,
              () => setSequenceModal(null),
            )
          }
          onClose={() => setSequenceModal(null)}
        />
      ) : null}

      {dropObjTarget ? (
        <ConfirmDialog
          title={`Confirm Drop ${dropObjTarget.obj.kind}: ${dropObjTarget.obj.name}`}
          message={`Permanently drop ${dropObjTarget.obj.kind} '${dropObjTarget.obj.name}' from '${dropObjTarget.database}'?`}
          sqlPreview={[
            dropObjectSql(
              dropObjTarget.session.driver,
              dropObjTarget.schema,
              dropObjTarget.obj,
            ),
          ]}
          confirmLabel={`Drop ${dropObjTarget.obj.kind}`}
          danger
          busy={ddlBusy}
          onConfirm={() =>
            void executeObjectDdl(
              dropObjTarget.session,
              dropObjTarget.database,
              dropObjTarget.schema,
              [
                dropObjectSql(
                  dropObjTarget.session.driver,
                  dropObjTarget.schema,
                  dropObjTarget.obj,
                ),
              ],
              `Dropped ${dropObjTarget.obj.kind} '${dropObjTarget.obj.name}'.`,
              () => setDropObjTarget(null),
            )
          }
          onCancel={() => setDropObjTarget(null)}
        />
      ) : null}

      {duplicateTarget ? (
        <Modal
          title={`Duplicate Table: ${duplicateTarget.table} (${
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
                  void executeObjectDdl(
                    duplicateTarget.session,
                    duplicateTarget.database,
                    duplicateTarget.schema,
                    duplicateTableSql(
                      duplicateTarget.session.driver,
                      duplicateTarget.schema,
                      duplicateTarget.table,
                      duplicateName,
                      duplicateTarget.withData,
                    ),
                    `Duplicated '${duplicateTarget.table}' to '${duplicateName.trim()}'.`,
                    () => setDuplicateTarget(null),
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
                duplicateTarget.session.driver,
                duplicateTarget.schema,
                duplicateTarget.table,
                duplicateName || `${duplicateTarget.table}_copy`,
                duplicateTarget.withData,
              ).join(";\n") + ";"}
            </pre>
          </div>
        </Modal>
      ) : null}

      {maintConfirm ? (
        <ConfirmDialog
          title={maintConfirm.title}
          message={maintConfirm.message}
          sqlPreview={maintConfirm.statements}
          confirmLabel={maintConfirm.confirmLabel}
          danger
          busy={ddlBusy}
          onConfirm={() =>
            void executeObjectDdl(
              maintConfirm.session,
              maintConfirm.database,
              maintConfirm.schema,
              maintConfirm.statements,
              maintConfirm.successMsg,
              () => setMaintConfirm(null),
            )
          }
          onCancel={() => {
            if (!ddlBusy) setMaintConfirm(null);
          }}
        />
      ) : null}

      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
    </aside>
  );
}
