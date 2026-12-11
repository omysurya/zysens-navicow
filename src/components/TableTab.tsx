import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import type { ColumnDef, StatementResult, TableSchema } from "../types";
import {
  DataGrid,
  GridFooterBar,
  GridPagerControls,
  loadSavedPageLimit,
  savePageLimit,
  type DataGridRef,
} from "./DataGrid";
import {
  IconComment,
  IconEdit,
  IconExport,
  IconLayers,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTable,
  IconTrash,
  IconWarning,
} from "./Icons";
import { ConfirmDialog, Modal, Notice } from "./ui";
import {
  addColumnSql,
  createIndexSql,
  dropColumnSql,
  dropIndexSql,
  editColumnSql,
} from "../lib/objectDdl";
import { suggestComments } from "../lib/commentSuggestions";
import {
  NAMING_CONVENTIONS,
  getConventionLabel,
  isValidName,
  loadNamingConvention,
  saveNamingConvention,
  suggestName,
  type NamingConvention,
} from "../lib/namingRules";
import {
  planBulkFieldEdit,
  type DefaultChange,
  type NullableChange,
} from "../lib/bulkFieldEdit";
import {
  buildSafeRowDeletes,
  buildSafeRowUpdates,
  formatEditLiteral,
  resolveDisplayedKey,
} from "../lib/gridEditSafety";
import {
  buildGroupByClause,
  buildOrderByClause,
  buildWhereClause,
  clearSavedTableCriteria,
  FILTER_OPERATORS,
  loadSavedTableCriteria,
  saveTableCriteria,
  tableCriteriaKey,
  type FilterOperator,
  type FilterRule,
  type GroupRule,
  type SortRule,
} from "../lib/tableCriteria";

interface TableTabProps {
  sessionId: string;
  profileId?: string;
  connectionName?: string;
  database: string;
  schema: string;
  table: string;
  driver: string;
  designRequestToken?: number;
  refreshToken?: number;
  onExport: () => void;
  onStatusChange?: (status: { mode: "table" | "design" | "edit"; hasFilter: boolean }) => void;
  notify?: (kind: "success" | "error" | "info", message: string) => void;
}

export function TableTab(props: TableTabProps) {
  const {
    sessionId,
    profileId,
    database,
    schema,
    table,
    driver,
    designRequestToken,
    refreshToken,
    onExport,
    onStatusChange,
    notify,
  } = props;

  const storageKey = tableCriteriaKey(profileId || sessionId, database, schema, table);
  const initialSaved = loadSavedTableCriteria(storageKey);

  const [result, setResult] = useState<StatementResult | null>(null);
  const [schemaInfo, setSchemaInfo] = useState<TableSchema | null>(null);
  const [rowCount, setRowCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filterInput, setFilterInput] = useState(initialSaved?.appliedFilter ?? "");
  const [appliedFilter, setAppliedFilter] = useState(initialSaved?.appliedFilter ?? "");
  const [appliedOrderClause, setAppliedOrderClause] = useState(
    initialSaved?.appliedOrderClause ?? "",
  );
  const [appliedGroupBy, setAppliedGroupBy] = useState(
    initialSaved?.appliedGroupBy ?? "",
  );
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const [criteriaMode, setCriteriaMode] = useState<"builder" | "text">(
    initialSaved?.mode ?? "builder",
  );
  const [filterRules, setFilterRules] = useState<FilterRule[]>(
    initialSaved?.filterRules ?? [],
  );
  const [sortRules, setSortRules] = useState<SortRule[]>(
    initialSaved?.sortRules ?? [],
  );
  const [groupRules, setGroupRules] = useState<GroupRule[]>(
    initialSaved?.groupRules ?? [],
  );
  const [textFilter, setTextFilter] = useState(initialSaved?.textFilter ?? "");
  const [textSort, setTextSort] = useState(initialSaved?.textSort ?? "");
  const [textGroup, setTextGroup] = useState(initialSaved?.textGroup ?? "");
  const [criteriaDirty, setCriteriaDirty] = useState(false);
  const [limit, setLimit] = useState(() => loadSavedPageLimit(200));
  const [offset, setOffset] = useState(0);
  const [orderBy, setOrderBy] = useState("");
  const [orderDir, setOrderDir] = useState("asc");
  const [showColumns, setShowColumns] = useState(Boolean(designRequestToken));
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);
  const [commentSuggestions, setCommentSuggestions] = useState<
    Map<string, string>
  >(new Map());
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [namingConvention, setNamingConvention] = useState<NamingConvention>(() =>
    loadNamingConvention(),
  );
  const [tick, setTick] = useState(0);
  const dataGridRef = useRef<DataGridRef>(null);
  const fetchSeqRef = useRef(0);
  const stopApplyRef = useRef(false);
  const [applying, setApplying] = useState(false);
  const [pendingEditCount, setPendingEditCount] = useState(0);
  const [gridSelectedRowCount, setGridSelectedRowCount] = useState(0);
  const [selectedRows, setSelectedRows] = useState<Set<number>>(() => new Set());

  const [insertOpen, setInsertOpen] = useState(false);
  const [insertValues, setInsertValues] = useState<Record<string, string>>({});
  const [insertNulls, setInsertNulls] = useState<Record<string, boolean>>({});
  const [inserting, setInserting] = useState(false);

  const [confirmAction, setConfirmAction] = useState<{
    kind: "update" | "delete" | "drop_col" | "drop_index" | "bulk_ddl";
    title: string;
    message: string;
    statements: string[];
    danger: boolean;
  } | null>(null);

  // Field (column) & Index CRUD modals
  const [addFieldOpen, setAddFieldOpen] = useState(false);
  const [fieldName, setFieldName] = useState("");
  const [fieldType, setFieldType] = useState("TEXT");
  const [fieldNullable, setFieldNullable] = useState(true);
  const [fieldDefault, setFieldDefault] = useState("");
  const [editingField, setEditingField] = useState<ColumnDef | null>(null);
  const [fieldBusy, setFieldBusy] = useState(false);

  const [addIndexOpen, setAddIndexOpen] = useState(false);
  const [indexName, setIndexName] = useState("");
  const [indexCols, setIndexCols] = useState<string[]>([]);
  const [indexUnique, setIndexUnique] = useState(false);

  const [bulkOpen, setBulkOpen] = useState(false);
  const [selectedCols, setSelectedCols] = useState<Set<string>>(() => new Set());
  const [bulkDataType, setBulkDataType] = useState("");
  const [bulkNullable, setBulkNullable] = useState<NullableChange>("keep");
  const [bulkDefaultChange, setBulkDefaultChange] =
    useState<DefaultChange>("keep");
  const [bulkDefaultValue, setBulkDefaultValue] = useState("");
  const [bulkApplyNaming, setBulkApplyNaming] = useState(false);

  // Reset paging and controls when another table is opened.
  useEffect(() => {
    setFilterInput("");
    setAppliedFilter("");
    setOffset(0);
    setOrderBy("");
    setOrderDir("asc");
    setResult(null);
    setRowCount(null);
    setSelectedRows(new Set());
    setPendingEditCount(0);
    setInsertOpen(false);
    setConfirmAction(null);
    setSelectedCols(new Set());
    setBulkOpen(false);
    setBulkDataType("");
    setBulkNullable("keep");
    setBulkDefaultChange("keep");
    setBulkDefaultValue("");
    setBulkApplyNaming(false);
    const saved = loadSavedTableCriteria(
      tableCriteriaKey(profileId || sessionId, database, schema, table),
    );
    setFilterInput(saved?.appliedFilter ?? "");
    setAppliedFilter(saved?.appliedFilter ?? "");
    setAppliedOrderClause(saved?.appliedOrderClause ?? "");
    setAppliedGroupBy(saved?.appliedGroupBy ?? "");
    setCriteriaMode(saved?.mode ?? "builder");
    setFilterRules(saved?.filterRules ?? []);
    setSortRules(saved?.sortRules ?? []);
    setGroupRules(saved?.groupRules ?? []);
    setTextFilter(saved?.textFilter ?? "");
    setTextSort(saved?.textSort ?? "");
    setTextGroup(saved?.textGroup ?? "");
    setCriteriaDirty(false);
  }, [sessionId, profileId, database, schema, table]);

  useEffect(() => {
    const mode: "table" | "design" | "edit" =
      pendingEditCount > 0 ? "edit" : showColumns ? "design" : "table";
    const hasFilter = Boolean(appliedFilter || appliedOrderClause || appliedGroupBy);
    onStatusChange?.({ mode, hasFilter });
  }, [pendingEditCount, showColumns, appliedFilter, appliedOrderClause, appliedGroupBy, onStatusChange]);

  useEffect(() => {
    if (designRequestToken && designRequestToken > 0) {
      setShowColumns(true);
    }
  }, [designRequestToken]);

  useEffect(() => {
    let cancelled = false;
    const reqId = ++fetchSeqRef.current;
    setLoading(true);
    setError("");
    void (async () => {
      try {
        const [data, info] = await Promise.all([
          api.fetchTable({
            sessionId,
            database,
            schema,
            table,
            orderBy: appliedOrderClause ? undefined : orderBy || undefined,
            orderDir,
            orderClause: appliedOrderClause || undefined,
            groupBy: appliedGroupBy || undefined,
            filter: appliedFilter || undefined,
            limit,
            offset,
          }),
          api.getTableSchema(sessionId, database, schema, table),
        ]);
        if (cancelled || fetchSeqRef.current !== reqId) return;
        setResult(data);
        setSchemaInfo(info);
        setLastRefreshedAt(new Date());
      } catch (caught) {
        if (!cancelled && fetchSeqRef.current === reqId) setError(errorMessage(caught));
      } finally {
        if (!cancelled && fetchSeqRef.current === reqId) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    sessionId,
    database,
    schema,
    table,
    appliedFilter,
    appliedOrderClause,
    appliedGroupBy,
    limit,
    offset,
    orderBy,
    orderDir,
    tick,
    refreshToken,
  ]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const total = await api.countTable(
          sessionId,
          database,
          schema,
          table,
          appliedFilter || undefined,
          appliedGroupBy || undefined,
        );
        if (!cancelled) setRowCount(total);
      } catch {
        if (!cancelled) setRowCount(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    sessionId,
    database,
    schema,
    table,
    appliedFilter,
    appliedGroupBy,
    tick,
    refreshToken,
  ]);

  function applyFilter() {
    const nextWhere = filterInput.trim();
    setOffset(0);
    setAppliedFilter(nextWhere);
    if (!nextWhere && !appliedOrderClause && !appliedGroupBy) {
      clearSavedTableCriteria(storageKey);
    } else {
      saveTableCriteria(storageKey, {
        mode: criteriaMode,
        filterRules,
        sortRules,
        groupRules,
        textFilter: nextWhere,
        textSort,
        textGroup,
        appliedFilter: nextWhere,
        appliedOrderClause,
        appliedGroupBy,
      });
    }
  }

  function switchCriteriaMode(nextMode: "builder" | "text") {
    if (nextMode === criteriaMode) return;
    if (nextMode === "text") {
      const cols = schemaInfo?.columns ?? [];
      setTextFilter(buildWhereClause(filterRules, driver, cols) || appliedFilter);
      setTextSort(buildOrderByClause(sortRules, driver) || appliedOrderClause);
      setTextGroup(buildGroupByClause(groupRules, driver) || appliedGroupBy);
    }
    setCriteriaMode(nextMode);
  }

  function applyCriteria() {
    const cols = schemaInfo?.columns ?? [];
    const where =
      criteriaMode === "builder"
        ? buildWhereClause(filterRules, driver, cols)
        : textFilter.trim();
    const order =
      criteriaMode === "builder"
        ? buildOrderByClause(sortRules, driver)
        : textSort.trim();
    const group =
      criteriaMode === "builder"
        ? buildGroupByClause(groupRules, driver)
        : textGroup.trim();
    setFilterInput(where);
    setAppliedFilter(where);
    setAppliedOrderClause(order);
    setAppliedGroupBy(group);
    setOffset(0);
    setCriteriaDirty(false);
    if (!where && !order && !group) {
      clearSavedTableCriteria(storageKey);
    } else {
      saveTableCriteria(storageKey, {
        mode: criteriaMode,
        filterRules,
        sortRules,
        groupRules,
        textFilter: criteriaMode === "text" ? textFilter : where,
        textSort: criteriaMode === "text" ? textSort : order,
        textGroup: criteriaMode === "text" ? textGroup : group,
        appliedFilter: where,
        appliedOrderClause: order,
        appliedGroupBy: group,
      });
    }
  }

  function clearCriteria() {
    setFilterRules([]);
    setSortRules([]);
    setGroupRules([]);
    setTextFilter("");
    setTextSort("");
    setTextGroup("");
    setFilterInput("");
    setAppliedFilter("");
    setAppliedOrderClause("");
    setAppliedGroupBy("");
    setOrderBy("");
    setOffset(0);
    setCriteriaDirty(false);
    clearSavedTableCriteria(storageKey);
  }

  function changeLimit(value: number) {
    const clamped = Math.max(1, Math.min(50000, Math.floor(value)));
    savePageLimit(clamped);
    setLimit(clamped);
    setOffset(0);
    setSelectedRows(new Set());
  }

  const rawColumns = result?.columns ?? [];
  const columns = rawColumns.map((col) => {
    const def = schemaInfo?.columns.find((c) => c.name === col.name);
    return {
      ...col,
      type_name: def?.raw_type || col.type_name,
    };
  });
  const rows = result?.rows ?? [];
  const resolvedKey = useMemo(
    () => (appliedGroupBy ? null : resolveDisplayedKey(schemaInfo, columns)),
    [appliedGroupBy, schemaInfo, columns],
  );
  const canEditGrid = Boolean(!appliedGroupBy && resolvedKey && schemaInfo);
  const page = Math.floor(offset / limit) + 1;
  const total = rowCount ?? 0;
  const pages = rowCount ? Math.max(1, Math.ceil(rowCount / limit)) : 1;
  const from = rowCount === 0 ? 0 : offset + 1;
  const to = Math.min(offset + rows.length, rowCount ?? offset + rows.length);
  const sortColumns = schemaInfo?.columns ?? [];
  const engineHint = driver === "mysql" ? "MySQL" : driver === "postgres" ? "PostgreSQL" : "SQLite";

  const lastRefreshText = lastRefreshedAt
    ? Date.now() - lastRefreshedAt.getTime() < 60_000
      ? "<1m"
      : lastRefreshedAt.toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
    : "-";

  const effectiveOrder =
    appliedOrderClause || (orderBy ? `${quoteIdent(orderBy)} ${orderDir.toUpperCase()}` : "");
  const executedSqlPreview = `${
    appliedGroupBy
      ? `SELECT ${appliedGroupBy}, COUNT(*) AS _count FROM ${qualifiedTable()}`
      : `SELECT * FROM ${qualifiedTable()}`
  }${appliedFilter ? ` WHERE ${appliedFilter}` : ""}${
    appliedGroupBy ? ` GROUP BY ${appliedGroupBy}` : ""
  }${effectiveOrder ? ` ORDER BY ${effectiveOrder}` : ""} LIMIT ${offset},${limit}`;

  function qualifiedTable(): string {
    return schema && driver !== "sqlite"
      ? `${quoteIdent(schema)}.${quoteIdent(table)}`
      : quoteIdent(table);
  }

  function formatLiteralForColumn(rawValue: string, col?: ColumnDef): string {
    return formatEditLiteral(rawValue, col, driver);
  }

  function requestApplyChanges() {
    const grid = dataGridRef.current;
    if (!grid) return;
    const changes = grid.getPendingChanges();
    if (changes.length === 0) return;

    const built = buildSafeRowUpdates({
      driver,
      database,
      schema,
      table,
      tableSchema: schemaInfo,
      displayedColumns: result?.columns ?? [],
      rows,
      changes,
      resolvedKey,
    });
    if (built.error) {
      setError(built.error);
      return;
    }
    if (built.statements.length === 0) return;

    const keyWarn =
      built.mutatedKeyColumns.length > 0
        ? ` Warning: modifying key column(s): ${built.mutatedKeyColumns.join(", ")}.`
        : "";
    setConfirmAction({
      kind: "update",
      title: "Confirm Update Records",
      message: `Update ${built.affectedRows} row(s) in ${built.targetLabel} matched by ${built.keyLabel}.${keyWarn}`,
      statements: built.statements,
      danger: false,
    });
  }

  function stopCurrentOperation() {
    fetchSeqRef.current += 1;
    stopApplyRef.current = true;
    setLoading(false);
    notify?.("info", "Stopped current operation.");
  }

  function requestDeleteSelected() {
    const targetIndices =
      selectedRows.size > 0
        ? Array.from(selectedRows)
        : (dataGridRef.current?.getSelectedRowIndices() ?? []);
    if (targetIndices.length === 0) return;
    const built = buildSafeRowDeletes({
      driver,
      database,
      schema,
      table,
      tableSchema: schemaInfo,
      displayedColumns: result?.columns ?? [],
      rows,
      rowIndices: targetIndices,
      resolvedKey,
    });
    if (built.error) {
      setError(built.error);
      return;
    }
    if (built.statements.length === 0) return;
    setConfirmAction({
      kind: "delete",
      title: "Confirm Delete Records",
      message: `Permanently delete ${built.statements.length} selected row(s) from ${built.targetLabel} matched by ${built.keyLabel}? This cannot be undone.`,
      statements: built.statements,
      danger: true,
    });
  }

  async function executeConfirmedAction() {
    if (!confirmAction) return;
    stopApplyRef.current = false;
    setApplying(true);
    setError("");
    try {
      let totalAffected = 0;
      let zeroAffectedCount = 0;
      let stoppedEarly = false;
      for (const sql of confirmAction.statements) {
        if (stopApplyRef.current) {
          stoppedEarly = true;
          break;
        }
        const res = await api.executeSql(sessionId, database, sql, 1);
        const affected = res.results.reduce((acc, r) => acc + (r.rows_affected ?? 0), 0);
        totalAffected += affected;
        if (affected === 0) zeroAffectedCount++;
      }
      if (stoppedEarly) {
        notify?.("info", `Stopped after ${totalAffected} affected record(s).`);
      } else if (confirmAction.kind === "update") {
        dataGridRef.current?.applyPendingChanges();
        setPendingEditCount(0);
        notify?.(
          zeroAffectedCount > 0 ? "info" : "success",
          zeroAffectedCount > 0
            ? `Updated ${totalAffected} record(s); ${zeroAffectedCount} statement(s) matched 0 rows.`
            : `Updated ${totalAffected || confirmAction.statements.length} record(s).`,
        );
      } else if (confirmAction.kind === "delete") {
        setSelectedRows(new Set());
        notify?.(
          "info",
          `Deleted ${totalAffected || confirmAction.statements.length} record(s).`,
        );
      } else if (confirmAction.kind === "bulk_ddl") {
        cancelBulkEdit();
        notify?.("success", `Applied ${confirmAction.statements.length} DDL statement(s).`);
      } else {
        notify?.("info", `${confirmAction.title} completed.`);
      }
      setConfirmAction(null);
      setTick((t) => t + 1);
    } catch (caught) {
      setError(errorMessage(caught));
      setConfirmAction(null);
    } finally {
      setApplying(false);
    }
  }

  function openInsertModal() {
    const initialVals: Record<string, string> = {};
    const initialNulls: Record<string, boolean> = {};
    for (const col of schemaInfo?.columns ?? []) {
      initialVals[col.name] = col.default ?? "";
      initialNulls[col.name] = col.nullable && col.default === null;
    }
    setInsertValues(initialVals);
    setInsertNulls(initialNulls);
    setInsertOpen(true);
  }

  async function submitInsert() {
    const cols = schemaInfo?.columns ?? [];
    if (cols.length === 0) return;
    const insertCols: string[] = [];
    const insertVals: string[] = [];
    for (const col of cols) {
      const isNull = insertNulls[col.name] ?? false;
      const raw = insertValues[col.name] ?? "";
      if (col.is_auto_increment && raw.trim() === "") continue;
      insertCols.push(quoteIdent(col.name));
      insertVals.push(isNull ? "NULL" : formatLiteralForColumn(raw, col));
    }
    const sql =
      insertCols.length === 0
        ? `INSERT INTO ${qualifiedTable()} DEFAULT VALUES`
        : `INSERT INTO ${qualifiedTable()} (${insertCols.join(", ")}) VALUES (${insertVals.join(", ")})`;

    setInserting(true);
    setError("");
    try {
      await api.executeSql(sessionId, database, sql, 1);
      setInsertOpen(false);
      setTick((t) => t + 1);
      notify?.("success", `Inserted new record into ${table}.`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setInserting(false);
    }
  }

  function fillComments() {
    if (showSuggestions) {
      setShowSuggestions(false);
      return;
    }
    if (!schemaInfo) return;
    const suggestions = suggestComments(
      schemaInfo.columns.map((c) => ({ name: c.name, raw_type: c.raw_type })),
    );
    const map = new Map(suggestions.map((s) => [s.name, s.suggested]));
    setCommentSuggestions(map);
    setShowSuggestions(true);
  }

  function toggleColSelection(name: string) {
    setSelectedCols((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function toggleSelectAllCols() {
    const allNames = (schemaInfo?.columns ?? []).map((c) => c.name);
    setSelectedCols((prev) =>
      prev.size === allNames.length ? new Set() : new Set(allNames),
    );
  }

  const bulkPlan = bulkOpen
    ? planBulkFieldEdit({
        driver,
        schema,
        table,
        columns: schemaInfo?.columns ?? [],
        selectedNames: Array.from(selectedCols),
        patch: {
          dataType: bulkDataType,
          nullable: bulkNullable,
          defaultChange: bulkDefaultChange,
          defaultValue: bulkDefaultValue,
          applyNamingConvention: bulkApplyNaming ? namingConvention : null,
        },
      })
    : { statements: [], warnings: [] };

  function cancelBulkEdit() {
    setSelectedCols(new Set());
    setBulkDataType("");
    setBulkNullable("keep");
    setBulkDefaultChange("keep");
    setBulkDefaultValue("");
    setBulkApplyNaming(false);
    setBulkOpen(false);
  }

  useEffect(() => {
    if (!bulkOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancelBulkEdit();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [bulkOpen]);

  function requestApplyBulkEdit() {
    if (bulkPlan.statements.length === 0) return;
    setConfirmAction({
      kind: "bulk_ddl",
      title: `Confirm Bulk Column Edit (${selectedCols.size} column${selectedCols.size === 1 ? "" : "s"})`,
      message: `Apply ${bulkPlan.statements.length} DDL statement(s) to table '${table}'? Review the SQL carefully before confirming.`,
      statements: bulkPlan.statements,
      danger: false,
    });
  }

  async function submitAddField() {
    if (!fieldName.trim()) {
      setError("Field name is required.");
      return;
    }
    const sql = addColumnSql(driver, schema, table, {
      name: fieldName,
      type: fieldType,
      nullable: fieldNullable,
      defaultValue: fieldDefault,
    });
    setFieldBusy(true);
    setError("");
    try {
      await api.executeSql(sessionId, database, sql, 1);
      setAddFieldOpen(false);
      setTick((t) => t + 1);
      notify?.("success", `Added field '${fieldName.trim()}'.`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setFieldBusy(false);
    }
  }

  async function submitEditField() {
    if (!editingField) return;
    const plan = editColumnSql(driver, schema, table, editingField, {
      name: fieldName,
      type: fieldType,
      nullable: fieldNullable,
      defaultValue: fieldDefault,
    });
    if (plan.statements.length === 0) {
      setEditingField(null);
      return;
    }
    setFieldBusy(true);
    setError("");
    try {
      await api.applyStructurePlan(sessionId, database, plan.statements);
      setEditingField(null);
      setTick((t) => t + 1);
      notify?.("success", `Updated field '${editingField.name}'.`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setFieldBusy(false);
    }
  }

  async function submitCreateIndex() {
    if (!indexName.trim() || indexCols.length === 0) {
      setError("Index name and at least one column are required.");
      return;
    }
    const sql = createIndexSql(
      driver,
      schema,
      table,
      indexName,
      indexCols,
      indexUnique,
    );
    setFieldBusy(true);
    setError("");
    try {
      await api.executeSql(sessionId, database, sql, 1);
      setAddIndexOpen(false);
      setTick((t) => t + 1);
      notify?.("success", `Created index '${indexName.trim()}'.`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setFieldBusy(false);
    }
  }

  function quoteIdent(name: string): string {
    if (driver === "mysql") return `\`${name.replace(/`/g, "``")}\``;
    return `"${name.replace(/"/g, '""')}"`;
  }

  return (
    <div className="tab-content">
      <div className="grid-toolbar">
        <span className="chip">
          <IconTable size={12} /> {schema ? `${schema}.${table}` : table}
        </span>
        <span
          className={`mode-badge ${
            pendingEditCount > 0
              ? "mode-edit"
              : showColumns
                ? "mode-design"
                : "mode-table"
          }`}
        >
          {pendingEditCount > 0
            ? `EDIT (${pendingEditCount})`
            : showColumns
              ? "DESIGN"
              : "TABLE"}
        </span>
        {appliedFilter || appliedOrderClause || appliedGroupBy ? (
          <span className="mode-badge tab-flt" title="Filter/Sort saved for this table">
            FILTER SAVED
          </span>
        ) : null}
        {canEditGrid && resolvedKey ? (
          <span
            className="badge result-edit-badge"
            title="Edits and deletes are strictly matched by this displayed key"
          >
            {resolvedKey.label}
          </span>
        ) : !loading && result ? (
          <span
            className="badge result-ro-badge"
            title={
              appliedGroupBy
                ? "GROUP BY results are read-only"
                : "Object has no Primary Key or Unique Key; editing disabled for safety"
            }
          >
            READ-ONLY
          </span>
        ) : null}
        <span className="toolbar-label">{engineHint}</span>
        <div className="spacer" />
        <div className="inline">
          <IconSearch size={14} />
          <input
            className="search-input"
            placeholder="WHERE clause, e.g. status = 'active'"
            value={filterInput}
            onChange={(event) => setFilterInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") applyFilter();
            }}
            title="SQL predicate appended after WHERE"
            spellCheck={false}
          />
          <button className="btn sm" onClick={applyFilter} title="Apply WHERE filter">
            Filter
          </button>
          {appliedFilter ? (
            <button
              className="btn sm ghost"
              title="Clear WHERE filter"
              onClick={() => {
                setFilterInput("");
                setAppliedFilter("");
                setOffset(0);
              }}
            >
              Clear
            </button>
          ) : null}
        </div>
        <select
          className="select"
          value={orderBy}
          onChange={(event) => {
            setOrderBy(event.target.value);
            setOffset(0);
          }}
          title="Sort column"
        >
          <option value="">Default order</option>
          {sortColumns.map((column) => (
            <option key={column.name} value={column.name}>
              {column.name}
            </option>
          ))}
        </select>
        <button
          className="btn sm"
          onClick={() => {
            setOrderDir((dir) => (dir === "asc" ? "desc" : "asc"));
            setOffset(0);
          }}
          title="Toggle sort direction"
        >
          {orderDir === "asc" ? "ASC" : "DESC"}
        </button>
        <button
          className={`btn sm${criteriaOpen || appliedFilter || appliedOrderClause || appliedGroupBy ? " primary" : ""}`}
          onClick={() => setCriteriaOpen((v) => !v)}
          title="Filter, Sort & Group By (Builder / Text)"
        >
          <IconSearch size={13} /> Filter &amp; Sort
          {appliedFilter || appliedOrderClause || appliedGroupBy ? " •" : ""}
        </button>
        <button
          className={`btn sm${showColumns ? " primary" : ""}`}
          onClick={() => setShowColumns((value) => !value)}
          title="Show column details"
        >
          <IconLayers size={13} /> Columns
        </button>
        <select
          className="select"
          value={namingConvention}
          onChange={(event) => {
            const next = event.target.value as NamingConvention;
            setNamingConvention(next);
            saveNamingConvention(next);
          }}
          title="Naming convention for column names"
        >
          {NAMING_CONVENTIONS.map((conv) => (
            <option key={conv} value={conv}>
              {getConventionLabel(conv)}
            </option>
          ))}
        </select>
        <button
          className="btn sm"
          onClick={() => setTick((value) => value + 1)}
          disabled={loading}
          title="Reload rows"
        >
          <IconRefresh size={13} /> Refresh
        </button>
        <button
          className="btn sm"
          onClick={openInsertModal}
          disabled={!schemaInfo || schemaInfo.columns.length === 0}
          title="Insert a new record"
        >
          <IconPlus size={13} /> Row
        </button>
        {selectedRows.size > 0 ? (
          <button
            className="btn sm danger"
            onClick={requestDeleteSelected}
            title="Delete selected rows"
          >
            <IconTrash size={13} /> Delete ({selectedRows.size})
          </button>
        ) : null}
        <button className="btn sm" onClick={onExport} title="Export this table">
          <IconExport size={13} /> Export
        </button>
        {pendingEditCount > 0 ? (
          <>
            <button
              className="btn sm ghost"
              onClick={() => dataGridRef.current?.discardPendingChanges()}
              title="Discard pending changes"
            >
              Discard
            </button>
            <button
              className="btn sm primary"
              onClick={requestApplyChanges}
              disabled={applying}
              title="Apply pending changes"
            >
              {applying ? "Applying…" : `Apply (${pendingEditCount})`}
            </button>
          </>
        ) : null}
      </div>

      {criteriaOpen ? (
        <div className="criteria-panel">
          <div className="criteria-head">
            <span style={{ fontWeight: 600, fontSize: 12 }}>
              Filter, Sort &amp; Group
            </span>
            <div className="objects-cats" role="tablist" aria-label="Criteria mode">
              <button
                type="button"
                className={`objects-cat-btn${criteriaMode === "builder" ? " active" : ""}`}
                onClick={() => switchCriteriaMode("builder")}
                title="Visual filter, sort & group builder"
              >
                Builder
              </button>
              <button
                type="button"
                className={`objects-cat-btn${criteriaMode === "text" ? " active" : ""}`}
                onClick={() => switchCriteriaMode("text")}
                title="Edit raw SQL WHERE, GROUP BY & ORDER BY"
              >
                Text
              </button>
            </div>
          </div>

          {criteriaMode === "builder" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="criteria-section">
                <div className="criteria-section-head">
                  <span>Filter (WHERE)</span>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      const col = sortColumns[0]?.name ?? "";
                      setFilterRules((prev) => [
                        ...prev,
                        {
                          id: `flt-${Date.now()}-${prev.length}`,
                          enabled: true,
                          column: col,
                          operator: "=",
                          value: "",
                          connector: "AND",
                          grouped: false,
                        },
                      ]);
                      setCriteriaDirty(true);
                    }}
                    title="Add filter condition"
                  >
                    + Condition
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      const col = sortColumns[0]?.name ?? "";
                      setFilterRules((prev) => [
                        ...prev,
                        {
                          id: `flt-${Date.now()}-${prev.length}`,
                          enabled: true,
                          column: col,
                          operator: "=",
                          value: "",
                          connector: "AND",
                          grouped: true,
                        },
                      ]);
                      setCriteriaDirty(true);
                    }}
                    title="Add grouped condition (...)"
                  >
                    ()+ Group
                  </button>
                </div>
                {filterRules.length === 0 ? (
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    Click &quot;+ Condition&quot; to add filter criteria.
                  </div>
                ) : (
                  filterRules.map((rule, idx) => {
                    const needsValue =
                      rule.operator !== "IS NULL" && rule.operator !== "IS NOT NULL";
                    const needsSecond = rule.operator === "BETWEEN";
                    return (
                      <div key={rule.id} className="criteria-row">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setFilterRules((prev) =>
                              prev.map((r) =>
                                r.id === rule.id ? { ...r, enabled: checked } : r,
                              ),
                            );
                            setCriteriaDirty(true);
                          }}
                        />
                        <button
                          type="button"
                          className={`btn sm${rule.grouped ? " primary" : " ghost"}`}
                          title="Wrap condition in parentheses (...)"
                          onClick={() => {
                            setFilterRules((prev) =>
                              prev.map((r) =>
                                r.id === rule.id ? { ...r, grouped: !r.grouped } : r,
                              ),
                            );
                            setCriteriaDirty(true);
                          }}
                        >
                          ( )
                        </button>
                        <select
                          className="select"
                          style={{ height: 26, minWidth: 130 }}
                          value={rule.column}
                          onChange={(e) => {
                            const val = e.target.value;
                            setFilterRules((prev) =>
                              prev.map((r) =>
                                r.id === rule.id ? { ...r, column: val } : r,
                              ),
                            );
                            setCriteriaDirty(true);
                          }}
                        >
                          {sortColumns.map((c) => (
                            <option key={c.name} value={c.name}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <select
                          className="select"
                          style={{ height: 26, minWidth: 120 }}
                          value={rule.operator}
                          onChange={(e) => {
                            const op = e.target.value as FilterOperator;
                            setFilterRules((prev) =>
                              prev.map((r) =>
                                r.id === rule.id ? { ...r, operator: op } : r,
                              ),
                            );
                            setCriteriaDirty(true);
                          }}
                        >
                          {FILTER_OPERATORS.map((op) => (
                            <option key={op} value={op}>
                              {op}
                            </option>
                          ))}
                        </select>
                        {needsValue ? (
                          <input
                            className="input"
                            style={{ height: 26, width: 150 }}
                            placeholder={
                              rule.operator === "IN" || rule.operator === "NOT IN"
                                ? "a, b, c"
                                : "value"
                            }
                            value={rule.value}
                            onChange={(e) => {
                              const val = e.target.value;
                              setFilterRules((prev) =>
                                prev.map((r) =>
                                  r.id === rule.id ? { ...r, value: val } : r,
                                ),
                              );
                              setCriteriaDirty(true);
                            }}
                          />
                        ) : null}
                        {needsSecond ? (
                          <input
                            className="input"
                            style={{ height: 26, width: 120 }}
                            placeholder="value 2"
                            value={rule.value2 ?? ""}
                            onChange={(e) => {
                              const val2 = e.target.value;
                              setFilterRules((prev) =>
                                prev.map((r) =>
                                  r.id === rule.id ? { ...r, value2: val2 } : r,
                                ),
                              );
                              setCriteriaDirty(true);
                            }}
                          />
                        ) : null}
                        {idx < filterRules.length - 1 ? (
                          <select
                            className="select"
                            style={{ height: 26, width: 66 }}
                            value={rule.connector}
                            onChange={(e) => {
                              const conn = e.target.value as "AND" | "OR";
                              setFilterRules((prev) =>
                                prev.map((r) =>
                                  r.id === rule.id ? { ...r, connector: conn } : r,
                                ),
                              );
                              setCriteriaDirty(true);
                            }}
                          >
                            <option value="AND">AND</option>
                            <option value="OR">OR</option>
                          </select>
                        ) : null}
                        <button
                          type="button"
                          className="mini-icon"
                          disabled={idx === 0}
                          onClick={() => {
                            setFilterRules((prev) => {
                              const next = [...prev];
                              [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                              return next;
                            });
                            setCriteriaDirty(true);
                          }}
                          title="Move up"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="mini-icon"
                          disabled={idx === filterRules.length - 1}
                          onClick={() => {
                            setFilterRules((prev) => {
                              const next = [...prev];
                              [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                              return next;
                            });
                            setCriteriaDirty(true);
                          }}
                          title="Move down"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="mini-icon"
                          onClick={() => {
                            setFilterRules((prev) => prev.filter((r) => r.id !== rule.id));
                            setCriteriaDirty(true);
                          }}
                          title="Remove condition"
                        >
                          ×
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="criteria-section">
                <div className="criteria-section-head">
                  <span>Sort By (ORDER BY)</span>
                  <button
                    type="button"
                    className="btn sm"
                    title="Add sort criterion"
                    onClick={() => {
                      const col = sortColumns[0]?.name ?? "";
                      setSortRules((prev) => [
                        ...prev,
                        {
                          id: `srt-${Date.now()}-${prev.length}`,
                          enabled: true,
                          column: col,
                          direction: "ASC",
                        },
                      ]);
                      setCriteriaDirty(true);
                    }}
                  >
                    + Sort
                  </button>
                </div>
                {sortRules.length === 0 ? (
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    Click &quot;+ Sort&quot; to add sort criteria.
                  </div>
                ) : (
                  sortRules.map((rule, idx) => (
                    <div key={rule.id} className="criteria-row">
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setSortRules((prev) =>
                            prev.map((r) =>
                              r.id === rule.id ? { ...r, enabled: checked } : r,
                            ),
                          );
                          setCriteriaDirty(true);
                        }}
                      />
                      <select
                        className="select"
                        style={{ height: 26, minWidth: 150 }}
                        value={rule.column}
                        onChange={(e) => {
                          const val = e.target.value;
                          setSortRules((prev) =>
                            prev.map((r) =>
                              r.id === rule.id ? { ...r, column: val } : r,
                            ),
                          );
                          setCriteriaDirty(true);
                        }}
                      >
                        {sortColumns.map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <select
                        className="select"
                        style={{ height: 26, width: 84 }}
                        value={rule.direction}
                        onChange={(e) => {
                          const dir = e.target.value as "ASC" | "DESC";
                          setSortRules((prev) =>
                            prev.map((r) =>
                              r.id === rule.id ? { ...r, direction: dir } : r,
                            ),
                          );
                          setCriteriaDirty(true);
                        }}
                      >
                        <option value="ASC">ASC</option>
                        <option value="DESC">DESC</option>
                      </select>
                      <button
                        type="button"
                        className="mini-icon"
                        disabled={idx === 0}
                        onClick={() => {
                          setSortRules((prev) => {
                            const next = [...prev];
                            [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                            return next;
                          });
                          setCriteriaDirty(true);
                        }}
                        title="Move up"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="mini-icon"
                        disabled={idx === sortRules.length - 1}
                        onClick={() => {
                          setSortRules((prev) => {
                            const next = [...prev];
                            [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                            return next;
                          });
                          setCriteriaDirty(true);
                        }}
                        title="Move down"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="mini-icon"
                        onClick={() => {
                          setSortRules((prev) => prev.filter((r) => r.id !== rule.id));
                          setCriteriaDirty(true);
                        }}
                        title="Remove sort"
                      >
                        ×
                      </button>
                    </div>
                  ))
                )}
              </div>

              <div className="criteria-section">
                <div className="criteria-section-head">
                  <span>Group By (GROUP BY)</span>
                  <button
                    type="button"
                    className="btn sm"
                    title="Add group by column"
                    onClick={() => {
                      const col = sortColumns[0]?.name ?? "";
                      setGroupRules((prev) => [
                        ...prev,
                        {
                          id: `grp-${Date.now()}-${prev.length}`,
                          enabled: true,
                          column: col,
                        },
                      ]);
                      setCriteriaDirty(true);
                    }}
                  >
                    + Group
                  </button>
                </div>
                {groupRules.length === 0 ? (
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    Click &quot;+ Group&quot; to add group by criteria.
                  </div>
                ) : (
                  groupRules.map((rule) => (
                    <div key={rule.id} className="criteria-row">
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setGroupRules((prev) =>
                            prev.map((r) =>
                              r.id === rule.id ? { ...r, enabled: checked } : r,
                            ),
                          );
                          setCriteriaDirty(true);
                        }}
                      />
                      <select
                        className="select"
                        style={{ height: 26, minWidth: 160 }}
                        value={rule.column}
                        onChange={(e) => {
                          const val = e.target.value;
                          setGroupRules((prev) =>
                            prev.map((r) =>
                              r.id === rule.id ? { ...r, column: val } : r,
                            ),
                          );
                          setCriteriaDirty(true);
                        }}
                      >
                        {sortColumns.map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="mini-icon"
                        onClick={() => {
                          setGroupRules((prev) => prev.filter((r) => r.id !== rule.id));
                          setCriteriaDirty(true);
                        }}
                        title="Remove group"
                      >
                        ×
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label style={{ fontSize: 11.5 }}>
                WHERE (Filter)
                <textarea
                  className="input mono"
                  style={{ width: "100%", height: 54, padding: 8, marginTop: 3, fontSize: 12 }}
                  placeholder="e.g. status = 'active' AND id > 10"
                  value={textFilter}
                  onChange={(e) => {
                    setTextFilter(e.target.value);
                    setCriteriaDirty(true);
                  }}
                  spellCheck={false}
                />
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <label style={{ fontSize: 11.5 }}>
                  GROUP BY
                  <input
                    className="input mono"
                    style={{ width: "100%", marginTop: 3, fontSize: 12 }}
                    placeholder="e.g. status, region"
                    value={textGroup}
                    onChange={(e) => {
                      setTextGroup(e.target.value);
                      setCriteriaDirty(true);
                    }}
                    spellCheck={false}
                  />
                </label>
                <label style={{ fontSize: 11.5 }}>
                  ORDER BY (Sort)
                  <input
                    className="input mono"
                    style={{ width: "100%", marginTop: 3, fontSize: 12 }}
                    placeholder="e.g. created_at DESC, id ASC"
                    value={textSort}
                    onChange={(e) => {
                      setTextSort(e.target.value);
                      setCriteriaDirty(true);
                    }}
                    spellCheck={false}
                  />
                </label>
              </div>
            </div>
          )}

          <div className="criteria-foot">
            <button
              type="button"
              className="btn sm primary"
              onClick={applyCriteria}
              title="Apply filter, sort & group (auto-saved for this table)"
            >
              Apply Filter &amp; Sort
            </button>
            {criteriaDirty ? (
              <span className="muted" style={{ fontSize: 11.5 }}>
                Criteria Edited
              </span>
            ) : null}
            <div className="spacer" style={{ flex: 1 }} />
            <button
              type="button"
              className="btn sm ghost"
              onClick={clearCriteria}
              title="Clear all filter, sort & group criteria"
            >
              Clear
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div style={{ padding: 12 }}>
          <Notice kind="error">{error}</Notice>
        </div>
      ) : null}

      {loading && !result ? (
        <div className="empty-panel">
          <span className="spinner" />
          Loading rows…
        </div>
      ) : (
        <DataGrid
          ref={dataGridRef}
          columns={columns}
          rows={rows}
          editable={canEditGrid}
          selectable={canEditGrid}
          keyColumnIndices={resolvedKey?.indices}
          keyKindLabel={resolvedKey?.kind === "pk" ? "PK" : "KEY"}
          selectedRows={selectedRows}
          onToggleRow={(rowIndex) =>
            setSelectedRows((prev) => {
              const next = new Set(prev);
              if (next.has(rowIndex)) next.delete(rowIndex);
              else next.add(rowIndex);
              return next;
            })
          }
          onToggleAllRows={() =>
            setSelectedRows((prev) =>
              prev.size === rows.length
                ? new Set()
                : new Set(rows.map((_, idx) => idx)),
            )
          }
          onPendingCountChange={setPendingEditCount}
          onRequestApply={requestApplyChanges}
          hideEditActions={true}
          onSelectionRowCountChange={setGridSelectedRowCount}
          rowNumberOffset={offset}
          onNotify={notify}
          emptyText={appliedFilter ? "No rows match the filter." : "Table is empty."}
        />
      )}

      <GridFooterBar
        canAdd={canEditGrid && Boolean(schemaInfo && schemaInfo.columns.length > 0) && !loading && !applying}
        canDelete={canEditGrid && (selectedRows.size > 0 || gridSelectedRowCount > 0) && !loading && !applying}
        canApply={canEditGrid && pendingEditCount > 0 && !applying}
        canDiscard={pendingEditCount > 0 && !applying}
        canRefresh={!loading}
        canStop={loading || applying}
        pendingCount={pendingEditCount}
        deleteCount={selectedRows.size || gridSelectedRowCount}
        sqlPreview={executedSqlPreview}
        metaText={`Rows ${from}-${to}${rowCount !== null ? ` of ${total.toLocaleString()}` : ""} | Last Refresh: ${lastRefreshText}${result ? ` | ${result.elapsed_ms} ms${result.truncated ? " · truncated" : ""}` : ""}`}
        onAdd={openInsertModal}
        onDelete={requestDeleteSelected}
        onApply={requestApplyChanges}
        onDiscard={() => dataGridRef.current?.discardPendingChanges()}
        onRefresh={() => setTick((value) => value + 1)}
        onStop={stopCurrentOperation}
        rightSlot={
          <GridPagerControls
            page={page}
            totalPages={pages}
            limit={limit}
            disabled={loading}
            hasNext={rowCount !== null ? offset + limit < rowCount : rows.length >= limit}
            canGoLast={rowCount !== null && page < pages}
            onPageChange={(nextPage) => {
              setSelectedRows(new Set());
              setOffset((nextPage - 1) * limit);
            }}
            onLimitChange={changeLimit}
          />
        }
      />

      {showColumns ? (
        <div className="columns-panel">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <span style={{ fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 8 }}>
              Columns
              {!isValidName(table, namingConvention) ? (
                <span
                  style={{
                    color: "var(--error)",
                    fontSize: 11,
                    fontWeight: 500,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                  title={`Table name "${table}" does not match ${getConventionLabel(namingConvention)}. Suggested: ${suggestName(table, namingConvention)}`}
                >
                  <IconWarning size={11} /> table: {suggestName(table, namingConvention)}
                </span>
              ) : null}
            </span>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <button
                className="btn sm"
                onClick={() => {
                  setFieldName("");
                  setFieldType(driver === "sqlite" ? "TEXT" : "VARCHAR(255)");
                  setFieldNullable(true);
                  setFieldDefault("");
                  setAddFieldOpen(true);
                }}
                title="Add a new field/column to this table"
              >
                <IconPlus size={12} /> Field
              </button>
              <button
                className="btn sm"
                onClick={() => {
                  setIndexName(`idx_${table}_${schemaInfo?.columns[0]?.name ?? "col"}`);
                  setIndexCols(
                    schemaInfo?.columns[0] ? [schemaInfo.columns[0].name] : [],
                  );
                  setIndexUnique(false);
                  setAddIndexOpen(true);
                }}
                disabled={!schemaInfo || schemaInfo.columns.length === 0}
                title="Create index on this table"
              >
                <IconPlus size={12} /> Index
              </button>
              <button
                className={`btn sm${bulkOpen ? " primary" : ""}`}
                onClick={() => setBulkOpen((v) => !v)}
                disabled={!schemaInfo || schemaInfo.columns.length === 0}
                title="Bulk edit selected columns"
              >
                Bulk Edit{selectedCols.size > 0 ? ` (${selectedCols.size})` : ""}
              </button>
              <button
                className="btn sm"
                onClick={fillComments}
                title="Generate column comments from field names"
                disabled={!schemaInfo || schemaInfo.columns.length === 0}
              >
                <IconComment size={12} />
                {showSuggestions ? "Hide" : "Fill with Comment"}
              </button>
            </div>
          </div>
          {bulkOpen ? (
            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 6,
                padding: 10,
                marginBottom: 10,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                <input
                  className="input"
                  style={{ width: 200 }}
                  placeholder="Type (keep, e.g. VARCHAR(255))"
                  value={bulkDataType}
                  onChange={(e) => setBulkDataType(e.target.value)}
                  spellCheck={false}
                />
                <select
                  className="select"
                  value={bulkNullable}
                  onChange={(e) => setBulkNullable(e.target.value as NullableChange)}
                  title="Nullable constraint"
                >
                  <option value="keep">Nullable: Keep</option>
                  <option value="nullable">NULL</option>
                  <option value="not_null">NOT NULL</option>
                </select>
                <select
                  className="select"
                  value={bulkDefaultChange}
                  onChange={(e) => setBulkDefaultChange(e.target.value as DefaultChange)}
                  title="Default value action"
                >
                  <option value="keep">Default: Keep</option>
                  <option value="set">Set default</option>
                  <option value="drop">Drop default</option>
                </select>
                {bulkDefaultChange === "set" ? (
                  <input
                    className="input"
                    style={{ width: 160 }}
                    placeholder="Default expr (e.g. 0 or '')"
                    value={bulkDefaultValue}
                    onChange={(e) => setBulkDefaultValue(e.target.value)}
                    spellCheck={false}
                  />
                ) : null}
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={bulkApplyNaming}
                    onChange={(e) => setBulkApplyNaming(e.target.checked)}
                  />
                  Rename to match {namingConvention}
                </label>
                <div style={{ flex: 1 }} />
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={cancelBulkEdit}
                  disabled={applying}
                  title="Cancel bulk edit (Esc)"
                >
                  Cancel (Esc)
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={requestApplyBulkEdit}
                  disabled={applying || bulkPlan.statements.length === 0}
                  title="Apply bulk column changes"
                >
                  {applying
                    ? "Applying…"
                    : `Apply DDL (${bulkPlan.statements.length})`}
                </button>
              </div>
              {bulkPlan.warnings.length > 0 ? (
                <div style={{ fontSize: 12, color: "var(--error)" }}>
                  {bulkPlan.warnings.map((w, idx) => (
                    <div key={idx}>{w}</div>
                  ))}
                </div>
              ) : null}
              {bulkPlan.statements.length > 0 ? (
                <pre
                  style={{
                    margin: 0,
                    padding: 8,
                    fontSize: 11,
                    background: "var(--bg-alt, rgba(0,0,0,0.15))",
                    borderRadius: 4,
                    maxHeight: 120,
                    overflow: "auto",
                  }}
                >
                  {bulkPlan.statements.join(";\n") + ";"}
                </pre>
              ) : (
                <div style={{ fontSize: 12, color: "var(--muted)" }}>
                  Select one or more columns below and configure changes to preview DDL.
                </div>
              )}
            </div>
          ) : null}
          <table>
            <thead>
              <tr>
                {bulkOpen ? (
                  <th style={{ width: 28 }}>
                    <input
                      type="checkbox"
                      checked={
                        (schemaInfo?.columns.length ?? 0) > 0 &&
                        selectedCols.size === (schemaInfo?.columns.length ?? 0)
                      }
                      onChange={toggleSelectAllCols}
                      title="Select all columns"
                    />
                  </th>
                ) : null}
                <th>#</th>
                <th>Column</th>
                <th>Type</th>
                <th>Nullable</th>
                <th>Default</th>
                <th>Keys</th>
                <th>Comment</th>
                <th style={{ width: 68 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {(schemaInfo?.columns ?? []).map((column) => {
                const suggested =
                  showSuggestions && commentSuggestions.has(column.name)
                    ? commentSuggestions.get(column.name)
                    : null;
                const displayComment = suggested ?? column.comment ?? "-";
                const nameValid = isValidName(column.name, namingConvention);
                const suggestedName = nameValid
                  ? null
                  : suggestName(column.name, namingConvention);
                return (
                  <tr key={column.name}>
                    {bulkOpen ? (
                      <td>
                        <input
                          type="checkbox"
                          checked={selectedCols.has(column.name)}
                          onChange={() => toggleColSelection(column.name)}
                          aria-label={`Select column ${column.name}`}
                        />
                      </td>
                    ) : null}
                    <td>{column.ordinal}</td>
                    <td style={{ color: "var(--text)" }}>
                      {column.name}
                      {!nameValid && suggestedName ? (
                        <span
                          style={{
                            marginLeft: 6,
                            color: "var(--error)",
                            fontSize: 11,
                            fontWeight: 600,
                          }}
                          title={`Does not match ${getConventionLabel(namingConvention)}. Suggested: ${suggestedName}`}
                        >
                          <IconWarning size={11} /> {suggestedName}
                        </span>
                      ) : null}
                    </td>
                    <td>{column.raw_type}</td>
                    <td>{column.nullable ? "YES" : "NO"}</td>
                    <td>{column.default ?? "-"}</td>
                    <td>
                      {column.is_primary_key ? <span className="badge pk">PK</span> : null}{" "}
                      {column.is_auto_increment ? (
                        <span className="badge auto">AUTO</span>
                      ) : null}
                    </td>
                    <td style={{ color: suggested ? "var(--accent)" : "inherit" }}>
                      {displayComment}
                    </td>
                    <td>
                      <div className="inline" style={{ gap: 2 }}>
                        <button
                          className="mini-icon"
                          title={`Edit field ${column.name}`}
                          aria-label={`Edit field ${column.name}`}
                          onClick={() => {
                            setEditingField(column);
                            setFieldName(column.name);
                            setFieldType(column.raw_type);
                            setFieldNullable(column.nullable);
                            setFieldDefault(column.default ?? "");
                          }}
                        >
                          <IconEdit size={11} />
                        </button>
                        <button
                          className="mini-icon"
                          title={`Drop field ${column.name}`}
                          aria-label={`Drop field ${column.name}`}
                          onClick={() =>
                            setConfirmAction({
                              kind: "drop_col",
                              title: `Confirm Drop Field: ${column.name}`,
                              message: `Permanently drop column '${column.name}' from '${table}'?`,
                              statements: [
                                dropColumnSql(driver, schema, table, column.name),
                              ],
                              danger: true,
                            })
                          }
                        >
                          <IconTrash size={11} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {schemaInfo?.columns.some(
                (c) => !isValidName(c.name, namingConvention),
              ) ? (
                <tr>
                  <td colSpan={bulkOpen ? 9 : 8} style={{ fontSize: 12, color: "var(--muted)" }}>
                    Some column names do not match the "{getConventionLabel(
                      namingConvention,
                    )}" convention.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          {showSuggestions && commentSuggestions.size > 0 ? (
            <div style={{ marginTop: 8, fontSize: 12, color: "var(--muted)" }}>
              Comments suggested from column names. Engine support for persisting
              column comments varies by driver (MySQL supports COMMENT; SQLite
              does not).
            </div>
          ) : null}

          {schemaInfo && schemaInfo.indexes.length > 0 ? (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 6 }}>
                Indexes ({schemaInfo.indexes.length})
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Index</th>
                    <th>Columns</th>
                    <th>Type</th>
                    <th style={{ width: 52 }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {schemaInfo.indexes.map((idx) => (
                    <tr key={idx.name}>
                      <td style={{ color: "var(--text)" }}>{idx.name}</td>
                      <td>{idx.columns.join(", ")}</td>
                      <td>
                        {idx.primary ? <span className="badge pk">PRIMARY</span> : null}{" "}
                        {idx.unique && !idx.primary ? (
                          <span className="badge auto">UNIQUE</span>
                        ) : null}
                        {!idx.primary && !idx.unique ? "INDEX" : null}
                      </td>
                      <td>
                        {!idx.primary ? (
                          <button
                            className="mini-icon"
                            title={`Drop index ${idx.name}`}
                            aria-label={`Drop index ${idx.name}`}
                            onClick={() =>
                              setConfirmAction({
                                kind: "drop_index",
                                title: `Confirm Drop Index: ${idx.name}`,
                                message: `Drop index '${idx.name}' from '${table}'?`,
                                statements: [
                                  dropIndexSql(driver, schema, table, idx.name),
                                ],
                                danger: true,
                              })
                            }
                          >
                            <IconTrash size={11} />
                          </button>
                        ) : (
                          "-"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}

      {insertOpen && schemaInfo ? (
        <Modal
          title={`Insert Record into ${table}`}
          onClose={() => {
            if (!inserting) setInsertOpen(false);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setInsertOpen(false)}
                disabled={inserting}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void submitInsert()}
                disabled={inserting}
              >
                {inserting ? "Inserting…" : "Insert Record"}
              </button>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: 420, overflow: "auto" }}>
            {schemaInfo.columns.map((col) => {
              const isNull = insertNulls[col.name] ?? false;
              return (
                <div key={col.name} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12 }}>
                    <span>
                      <strong>{col.name}</strong>{" "}
                      <span className="muted">({col.raw_type})</span>
                      {col.is_primary_key ? <span className="badge pk" style={{ marginLeft: 6 }}>PK</span> : null}
                    </span>
                    {col.nullable ? (
                      <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5 }}>
                        <input
                          type="checkbox"
                          checked={isNull}
                          onChange={(e) =>
                            setInsertNulls((prev) => ({
                              ...prev,
                              [col.name]: e.target.checked,
                            }))
                          }
                        />
                        NULL
                      </label>
                    ) : null}
                  </div>
                  <input
                    className="input"
                    disabled={isNull}
                    placeholder={
                      col.is_auto_increment
                        ? "Auto-increment (leave empty)"
                        : col.default !== null
                          ? `Default: ${col.default}`
                          : "Enter value"
                    }
                    value={insertValues[col.name] ?? ""}
                    onChange={(e) =>
                      setInsertValues((prev) => ({
                        ...prev,
                        [col.name]: e.target.value,
                      }))
                    }
                  />
                </div>
              );
            })}
          </div>
        </Modal>
      ) : null}

      {confirmAction ? (
        <ConfirmDialog
          title={confirmAction.title}
          message={confirmAction.message}
          sqlPreview={confirmAction.statements}
          confirmLabel={
            confirmAction.kind === "delete"
              ? "Delete Records"
              : confirmAction.kind === "drop_col"
                ? "Drop Field"
                : confirmAction.kind === "drop_index"
                  ? "Drop Index"
                  : "Apply Updates"
          }
          danger={confirmAction.danger}
          busy={applying}
          onConfirm={() => void executeConfirmedAction()}
          onCancel={() => setConfirmAction(null)}
        />
      ) : null}

      {addFieldOpen ? (
        <Modal
          title={`Add Field to ${table}`}
          onClose={() => {
            if (!fieldBusy) setAddFieldOpen(false);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setAddFieldOpen(false)}
                disabled={fieldBusy}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void submitAddField()}
                disabled={fieldBusy || !fieldName.trim()}
              >
                {fieldBusy ? "Adding..." : "Add Field"}
              </button>
            </>
          }
        >
          <div className="row-gap">
            <div className="form-grid">
              <div className="field">
                <label htmlFor="add-field-name">Field Name</label>
                <input
                  id="add-field-name"
                  value={fieldName}
                  onChange={(e) => setFieldName(e.target.value)}
                  placeholder="e.g. phone_number"
                  autoFocus
                />
              </div>
              <div className="field">
                <label htmlFor="add-field-type">Data Type</label>
                <input
                  id="add-field-type"
                  value={fieldType}
                  onChange={(e) => setFieldType(e.target.value)}
                  placeholder="VARCHAR(255) / INTEGER"
                />
              </div>
              <div className="field">
                <label htmlFor="add-field-default">Default (optional)</label>
                <input
                  id="add-field-default"
                  value={fieldDefault}
                  onChange={(e) => setFieldDefault(e.target.value)}
                  placeholder="e.g. '' or 0"
                />
              </div>
              <div className="check-row" style={{ alignItems: "flex-end" }}>
                <input
                  id="add-field-null"
                  type="checkbox"
                  checked={fieldNullable}
                  onChange={(e) => setFieldNullable(e.target.checked)}
                />
                <label htmlFor="add-field-null">Nullable (NULL)</label>
              </div>
            </div>
            <pre className="plan-box">
              {addColumnSql(driver, schema, table, {
                name: fieldName || "new_column",
                type: fieldType,
                nullable: fieldNullable,
                defaultValue: fieldDefault,
              })}
            </pre>
          </div>
        </Modal>
      ) : null}

      {editingField ? (
        <Modal
          title={`Confirm Alter Field: ${editingField.name}`}
          onClose={() => {
            if (!fieldBusy) setEditingField(null);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setEditingField(null)}
                disabled={fieldBusy}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void submitEditField()}
                disabled={
                  fieldBusy ||
                  editColumnSql(driver, schema, table, editingField, {
                    name: fieldName,
                    type: fieldType,
                    nullable: fieldNullable,
                    defaultValue: fieldDefault,
                  }).statements.length === 0
                }
              >
                {fieldBusy ? "Applying..." : "Confirm Alter Field"}
              </button>
            </>
          }
        >
          {(() => {
            const plan = editColumnSql(driver, schema, table, editingField, {
              name: fieldName,
              type: fieldType,
              nullable: fieldNullable,
              defaultValue: fieldDefault,
            });
            return (
              <div className="row-gap">
                <Notice kind="info">
                  Altering a column directly modifies the table structure in the database.
                </Notice>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="edit-field-name">Field Name</label>
                    <input
                      id="edit-field-name"
                      value={fieldName}
                      onChange={(e) => setFieldName(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="edit-field-type">Data Type</label>
                    <input
                      id="edit-field-type"
                      value={fieldType}
                      onChange={(e) => setFieldType(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="edit-field-default">Default</label>
                    <input
                      id="edit-field-default"
                      value={fieldDefault}
                      onChange={(e) => setFieldDefault(e.target.value)}
                    />
                  </div>
                  <div className="check-row" style={{ alignItems: "flex-end" }}>
                    <input
                      id="edit-field-null"
                      type="checkbox"
                      checked={fieldNullable}
                      onChange={(e) => setFieldNullable(e.target.checked)}
                    />
                    <label htmlFor="edit-field-null">Nullable (NULL)</label>
                  </div>
                </div>
                {plan.warnings.map((w, i) => (
                  <Notice key={i} kind="warn">
                    {w}
                  </Notice>
                ))}
                {plan.statements.length > 0 ? (
                  <pre className="plan-box">{plan.statements.join(";\n") + ";"}</pre>
                ) : null}
              </div>
            );
          })()}
        </Modal>
      ) : null}

      {addIndexOpen && schemaInfo ? (
        <Modal
          title={`Create Index on ${table}`}
          onClose={() => {
            if (!fieldBusy) setAddIndexOpen(false);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setAddIndexOpen(false)}
                disabled={fieldBusy}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void submitCreateIndex()}
                disabled={fieldBusy || !indexName.trim() || indexCols.length === 0}
              >
                {fieldBusy ? "Creating..." : "Create Index"}
              </button>
            </>
          }
        >
          <div className="row-gap">
            <div className="form-grid">
              <div className="field">
                <label htmlFor="idx-name">Index Name</label>
                <input
                  id="idx-name"
                  value={indexName}
                  onChange={(e) => setIndexName(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="check-row" style={{ alignItems: "flex-end" }}>
                <input
                  id="idx-unique"
                  type="checkbox"
                  checked={indexUnique}
                  onChange={(e) => setIndexUnique(e.target.checked)}
                />
                <label htmlFor="idx-unique">Unique index</label>
              </div>
            </div>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                Select Columns
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {schemaInfo.columns.map((col) => {
                  const checked = indexCols.includes(col.name);
                  return (
                    <label
                      key={col.name}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        fontSize: 12,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setIndexCols((prev) =>
                            e.target.checked
                              ? [...prev, col.name]
                              : prev.filter((c) => c !== col.name),
                          )
                        }
                      />
                      {col.name}
                    </label>
                  );
                })}
              </div>
            </div>
            {indexCols.length > 0 ? (
              <pre className="plan-box">
                {createIndexSql(
                  driver,
                  schema,
                  table,
                  indexName || "idx_name",
                  indexCols,
                  indexUnique,
                )}
              </pre>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
