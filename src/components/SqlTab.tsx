import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import {
  getSqlCompletions,
  type CompletionItem,
  type CompletionResult,
} from "../lib/sqlAutocomplete";
import { upsertSavedQuery, type SavedQuery } from "../lib/savedQueries";
import { formatSql } from "../lib/sqlFormatter";
import { tokenizeSqlForHighlight } from "../lib/sqlHighlight";
import {
  diagnoseSql,
  extractSqlSymbols,
  findDeclaration,
  getSymbolInfo,
  renameSymbol,
  wordAtOffset,
} from "../lib/sqlInsight";
import {
  exportResultToBytes,
  RESULT_EXPORT_FORMATS,
  type ResultExportFormat,
} from "../lib/spreadsheetExport";
import type {
  ColumnDef,
  Driver,
  QueryResponse,
  StatementResult,
  TableSchema,
} from "../types";
import {
  DataGrid,
  GridFooterBar,
  GridPagerControls,
  loadSavedPageLimit,
  savePageLimit,
  type DataGridRef,
} from "./DataGrid";
import {
  analyzeEditableQueryResult,
  buildSafeRowDeletes,
  buildSafeRowUpdates,
  formatEditLiteral,
  qualifyTableName,
  quoteSqlIdent,
} from "../lib/gridEditSafety";
import { ConfirmDialog, Modal, Notice } from "./ui";
import {
  IconFormat,
  IconDatabase,
  IconExport,
  IconPlay,
  IconRefresh,
  IconTerminal,
  IconTrash,
} from "./Icons";

interface SqlTabProps {
  sessionId: string;
  profileId: string;
  driver: Driver;
  database: string;
  databases: string[];
  initialSql?: string;
  savedQueryId?: string;
  savedQueryName?: string;
  onSavedQuery?: (query: SavedQuery) => void;
  onSchemaChanged?: () => void;
  onStatusChange?: (status: {
    dirty: boolean;
    database: string;
    queryName?: string;
  }) => void;
  notify?: (kind: "success" | "error" | "info", message: string) => void;
}

export function SqlTab(props: SqlTabProps) {
  const {
    sessionId,
    profileId,
    driver,
    databases,
    initialSql,
    savedQueryId,
    savedQueryName,
    onSavedQuery,
    onSchemaChanged,
    onStatusChange,
    notify,
  } = props;
  const [database, setDatabase] = useState(props.database);
  const [sql, setSql] = useState(
    initialSql ??
      "-- Write SQL here. Press Cmd/Ctrl + Enter to run.\n-- Statements are executed one by one.\n",
  );
  const [response, setResponse] = useState<QueryResponse | null>(null);
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [maxRows, setMaxRows] = useState(10000);
  const [autoPretty, setAutoPretty] = useState(true);
  const [exportFormat, setExportFormat] = useState<ResultExportFormat>("xlsx");
  const [currentQueryId, setCurrentQueryId] = useState<string | undefined>(
    savedQueryId,
  );
  const [currentQueryName, setCurrentQueryName] = useState<string>(
    savedQueryName ?? "",
  );
  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const [saveModalMode, setSaveModalMode] = useState<"save" | "save_as">("save");
  const [saveNameDraft, setSaveNameDraft] = useState("");
  const [cursorOffset, setCursorOffset] = useState(0);
  const [tableMeta, setTableMeta] = useState<
    Map<string, { schema: string; name: string }>
  >(() => new Map());
  const [knownSchemas, setKnownSchemas] = useState<string[]>([]);
  const [dbObjects, setDbObjects] = useState<
    Array<{ schema: string; name: string; kind: string }>
  >([]);
  const [schemaCache, setSchemaCache] = useState<Map<string, TableSchema>>(
    () => new Map(),
  );
  const [metaTick, setMetaTick] = useState(0);
  const [acResult, setAcResult] = useState<CompletionResult | null>(null);
  const [acIndex, setAcIndex] = useState(0);
  const [acPos, setAcPos] = useState<{ top: number; left: number }>({
    top: 36,
    left: 56,
  });
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [insightNotice, setInsightNotice] = useState("");
  const resultGridRefs = useRef<Map<number, DataGridRef | null>>(new Map());
  const runSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const stopApplyRef = useRef(false);
  const [pendingByResult, setPendingByResult] = useState<Record<number, number>>({});
  const [selectedRowsByResult, setSelectedRowsByResult] = useState<
    Record<number, Set<number>>
  >({});
  const [gridSelectedRowCountByResult, setGridSelectedRowCountByResult] = useState<
    Record<number, number>
  >({});
  const [refreshingResultIndex, setRefreshingResultIndex] = useState<number | null>(null);
  const [lastRefreshByResult, setLastRefreshByResult] = useState<Record<number, string>>({});
  const [defaultPageLimit, setDefaultPageLimit] = useState(() => loadSavedPageLimit(200));
  const [pageByResult, setPageByResult] = useState<Record<number, number>>({});
  const [limitByResult, setLimitByResult] = useState<Record<number, number>>({});
  const [applyingResultUpdate, setApplyingResultUpdate] = useState(false);
  const [confirmResultUpdate, setConfirmResultUpdate] = useState<{
    resultIndex: number;
    kind: "update" | "delete";
    title: string;
    message: string;
    statements: string[];
    targetLabel: string;
    danger: boolean;
  } | null>(null);
  const [insertModal, setInsertModal] = useState<{
    resultIndex: number;
    schema: string;
    table: string;
    columns: ColumnDef[];
    values: Record<string, string>;
    nulls: Record<string, boolean>;
  } | null>(null);
  const [insertingRow, setInsertingRow] = useState(false);
  const requestedSchemasRef = useRef<Set<string>>(new Set());
  const lastSavedSqlRef = useRef<string>(
    initialSql ??
      "-- Write SQL here. Press Cmd/Ctrl + Enter to run.\n-- Statements are executed one by one.\n",
  );
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const lines = sql.split("\n").length;
  const isDirty = sql.trim().length > 0 && sql !== lastSavedSqlRef.current;

  useEffect(() => {
    onStatusChange?.({
      dirty: isDirty,
      database,
      queryName: currentQueryName || undefined,
    });
  }, [isDirty, database, currentQueryName, onStatusChange]);

  useEffect(() => {
    let cancelled = false;
    requestedSchemasRef.current = new Set();
    setSchemaCache(new Map());
    void (async () => {
      try {
        const schemas = await api.listSchemas(sessionId, database);
        const schemaList = schemas.length > 0 ? schemas : [""];
        const perSchema = await Promise.all(
          schemaList.map((sc) =>
            api.listObjects(sessionId, database, sc).catch(() => []),
          ),
        );
        if (cancelled) return;
        setKnownSchemas(schemas);
        const objs: Array<{ schema: string; name: string; kind: string }> = [];
        const map = new Map<string, { schema: string; name: string }>();
        for (const list of perSchema) {
          for (const obj of list) {
            if (obj.kind === "table" || obj.kind === "view") {
              objs.push({
                schema: obj.schema,
                name: obj.name,
                kind: obj.kind,
              });
              map.set(obj.name.toLowerCase(), {
                schema: obj.schema,
                name: obj.name,
              });
            }
          }
        }
        setDbObjects(objs);
        setTableMeta(map);
        // Prefetch up to 40 table schemas so column names highlight and autocomplete immediately.
        const entries = Array.from(map.entries()).slice(0, 40);
        for (const [key] of entries) {
          requestedSchemasRef.current.add(key);
        }
        const loadedSchemas = await Promise.all(
          entries.map(async ([key, meta]) => {
            try {
              const s = await api.getTableSchema(
                sessionId,
                database,
                meta.schema,
                meta.name,
              );
              return [key, s] as const;
            } catch {
              return null;
            }
          }),
        );
        if (cancelled) return;
        setSchemaCache((prev) => {
          const next = new Map(prev);
          for (const item of loadedSchemas) {
            if (item) {
              const [key, s] = item;
              next.set(key, s);
              if (s.schema) {
                next.set(`${s.schema.toLowerCase()}.${s.name.toLowerCase()}`, s);
              }
            }
          }
          return next;
        });
      } catch {
        if (!cancelled) setTableMeta(new Map());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, database, metaTick]);

  const knownTableNames = useMemo(
    () => new Set(tableMeta.keys()),
    [tableMeta],
  );

  const knownDatabaseNames = useMemo(() => {
    const set = new Set<string>();
    for (const db of databases) {
      if (db) set.add(db.toLowerCase());
    }
    if (database) set.add(database.toLowerCase());
    return set;
  }, [databases, database]);

  const knownColumnNames = useMemo(() => {
    const set = new Set<string>();
    for (const schema of schemaCache.values()) {
      for (const col of schema.columns) {
        set.add(col.name.toLowerCase());
      }
    }
    return set;
  }, [schemaCache]);

  const knownSchemaNames = useMemo(() => {
    const set = new Set<string>();
    for (const sc of knownSchemas) {
      if (sc) set.add(sc.toLowerCase());
    }
    return set;
  }, [knownSchemas]);

  const localAliases = useMemo(() => {
    const set = new Set<string>();
    for (const sym of extractSqlSymbols(sql)) {
      set.add(sym.name.toLowerCase());
    }
    return set;
  }, [sql]);

  const highlightTokens = useMemo(
    () =>
      tokenizeSqlForHighlight(sql, {
        driver,
        databases: knownDatabaseNames,
        schemas: knownSchemaNames,
        tables: knownTableNames,
        columns: knownColumnNames,
        aliases: localAliases,
      }),
    [
      sql,
      driver,
      knownDatabaseNames,
      knownSchemaNames,
      knownTableNames,
      knownColumnNames,
      localAliases,
    ],
  );

  const diagnostics = useMemo(
    () => diagnoseSql(sql, knownTableNames),
    [sql, knownTableNames],
  );

  const symbolInfo = useMemo(
    () => getSymbolInfo(sql, cursorOffset, schemaCache, knownTableNames),
    [sql, cursorOffset, schemaCache, knownTableNames],
  );

  useEffect(() => {
    const key = symbolInfo?.tableToLoad;
    if (!key || requestedSchemasRef.current.has(key)) return;
    const meta = tableMeta.get(key);
    if (!meta) return;
    requestedSchemasRef.current.add(key);
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await api.getTableSchema(
          sessionId,
          database,
          meta.schema,
          meta.name,
        );
        if (cancelled) return;
        setSchemaCache((prev) => {
          const next = new Map(prev);
          next.set(key, loaded);
          if (loaded.schema) {
            next.set(`${loaded.schema.toLowerCase()}.${loaded.name.toLowerCase()}`, loaded);
          }
          return next;
        });
      } catch {
        // Ignore transient schema fetch failures while typing.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [symbolInfo?.tableToLoad, tableMeta, sessionId, database]);

  function jumpToOffset(offset: number, length = 0) {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(offset, offset + length);
    setCursorOffset(offset);
  }

  function handleGoToDeclaration() {
    const found = findDeclaration(sql, cursorOffset);
    if (!found) {
      setInsightNotice("No local CTE, alias, or CREATE TABLE declaration found.");
      return;
    }
    setInsightNotice("");
    jumpToOffset(found.offset, found.symbol.name.length);
  }

  function openRename() {
    const token = wordAtOffset(sql, cursorOffset);
    if (!token) {
      setInsightNotice("Place cursor on an identifier to rename.");
      return;
    }
    setInsightNotice("");
    setRenameValue(token.word);
    setRenameOpen(true);
  }

  function applyRename() {
    const res = renameSymbol(sql, cursorOffset, renameValue);
    if (!res) {
      setInsightNotice("Enter a valid SQL identifier name.");
      return;
    }
    setSql(res.sql);
    setRenameOpen(false);
    setInsightNotice(`Renamed '${res.oldName}' (${res.count} occurrence(s)).`);
  }

  function applyFormat() {
    const formatted = formatSql(sql, driver);
    setSql(formatted);
    return formatted;
  }

  function saveCurrentQuery(forceNewName = false) {
    if (!forceNewName && currentQueryId && currentQueryName) {
      const { saved } = upsertSavedQuery({
        id: currentQueryId,
        profileId,
        driver,
        database,
        name: currentQueryName,
        sql,
      });
      setCurrentQueryId(saved.id);
      setCurrentQueryName(saved.name);
      lastSavedSqlRef.current = sql;
      onSavedQuery?.(saved);
      notify?.("success", `Saved query '${saved.name}'.`);
      return;
    }
    setSaveModalMode(forceNewName ? "save_as" : "save");
    setSaveNameDraft(
      forceNewName && currentQueryName
        ? `${currentQueryName} (copy)`
        : currentQueryName || `Query ${database || ""}`.trim(),
    );
    setSaveModalOpen(true);
  }

  function submitSaveQuery() {
    const name = saveNameDraft.trim();
    if (!name) return;
    const isSaveAs = saveModalMode === "save_as";
    const { saved } = upsertSavedQuery({
      id: isSaveAs ? undefined : currentQueryId,
      profileId,
      driver,
      database,
      name,
      sql,
    });
    setCurrentQueryId(saved.id);
    setCurrentQueryName(saved.name);
    lastSavedSqlRef.current = sql;
    setSaveModalOpen(false);
    onSavedQuery?.(saved);
    notify?.("success", `Saved query '${saved.name}'.`);
  }

  const resultAnalyses = useMemo(
    () =>
      (response?.results ?? []).map((res) =>
        analyzeEditableQueryResult({
          sql: res.statement,
          displayedColumns: res.columns,
          dbObjects,
          schemaCache,
          driver,
          currentDatabase: database,
        }),
      ),
    [response, dbObjects, schemaCache, driver, database],
  );

  useEffect(() => {
    const missing = resultAnalyses
      .map((a) => (!a.editable ? a.missingSchemaTarget : undefined))
      .filter((t): t is { schema: string; table: string } => Boolean(t));
    if (missing.length === 0) return;

    let cancelled = false;
    for (const target of missing) {
      const qualKey = `${target.schema.toLowerCase()}.${target.table.toLowerCase()}`;
      if (requestedSchemasRef.current.has(qualKey)) continue;
      requestedSchemasRef.current.add(qualKey);
      void (async () => {
        try {
          const loaded = await api.getTableSchema(
            sessionId,
            database,
            target.schema,
            target.table,
          );
          if (cancelled) return;
          setSchemaCache((prev) => {
            const next = new Map(prev);
            next.set(qualKey, loaded);
            next.set(target.table.toLowerCase(), loaded);
            return next;
          });
        } catch {
          // Ignore transient metadata fetch errors
        }
      })();
    }
    return () => {
      cancelled = true;
    };
  }, [resultAnalyses, sessionId, database]);

  function getResultPageSlice(res: StatementResult, index: number) {
    const limit = limitByResult[index] ?? defaultPageLimit;
    const totalRows = res.rows.length;
    const totalPages = Math.max(1, Math.ceil(totalRows / limit));
    const page = Math.max(1, Math.min(pageByResult[index] ?? 1, totalPages));
    const pageOffset = (page - 1) * limit;
    const pageRows = res.rows.slice(pageOffset, pageOffset + limit);
    const from = totalRows === 0 ? 0 : pageOffset + 1;
    const to = Math.min(pageOffset + pageRows.length, totalRows);
    return { limit, totalRows, totalPages, page, pageOffset, pageRows, from, to };
  }

  function requestApplyQueryResult(resultIndex: number) {
    const res = response?.results[resultIndex];
    const analysis = resultAnalyses[resultIndex];
    const grid = resultGridRefs.current.get(resultIndex);
    if (!res || !analysis || !analysis.editable || !grid) return;

    const changes = grid.getPendingChanges();
    if (changes.length === 0) return;

    const { pageRows } = getResultPageSlice(res, resultIndex);
    const built = buildSafeRowUpdates({
      driver,
      database,
      schema: analysis.schema,
      table: analysis.table,
      tableSchema: analysis.tableSchema,
      displayedColumns: res.columns,
      rows: pageRows,
      changes,
      readOnlyColumnIndices: analysis.readOnlyColumnIndices,
      resolvedKey: analysis.resolvedKey,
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

    setConfirmResultUpdate({
      resultIndex,
      kind: "update",
      title: "Confirm Update Query Result",
      message: `Update ${built.affectedRows} row(s) in ${built.targetLabel} matched by ${built.keyLabel}.${keyWarn}`,
      statements: built.statements,
      targetLabel: built.targetLabel,
      danger: false,
    });
  }

  function requestDeleteQueryResult(resultIndex: number) {
    const res = response?.results[resultIndex];
    const analysis = resultAnalyses[resultIndex];
    const grid = resultGridRefs.current.get(resultIndex);
    if (!res || !analysis || !analysis.editable) return;

    const checked = selectedRowsByResult[resultIndex];
    const targetIndices =
      checked && checked.size > 0
        ? Array.from(checked)
        : (grid?.getSelectedRowIndices() ?? []);
    if (targetIndices.length === 0) return;

    const { pageRows } = getResultPageSlice(res, resultIndex);
    const built = buildSafeRowDeletes({
      driver,
      database,
      schema: analysis.schema,
      table: analysis.table,
      tableSchema: analysis.tableSchema,
      displayedColumns: res.columns,
      rows: pageRows,
      rowIndices: targetIndices,
      resolvedKey: analysis.resolvedKey,
    });

    if (built.error) {
      setError(built.error);
      return;
    }
    if (built.statements.length === 0) return;

    setConfirmResultUpdate({
      resultIndex,
      kind: "delete",
      title: "Confirm Delete Records",
      message: `Permanently delete ${built.statements.length} selected row(s) from ${built.targetLabel} matched by ${built.keyLabel}? This cannot be undone.`,
      statements: built.statements,
      targetLabel: built.targetLabel,
      danger: true,
    });
  }

  function openInsertForQueryResult(resultIndex: number) {
    const analysis = resultAnalyses[resultIndex];
    if (!analysis || !analysis.editable) return;
    const values: Record<string, string> = {};
    const nulls: Record<string, boolean> = {};
    for (const col of analysis.tableSchema.columns) {
      values[col.name] = col.default ?? "";
      nulls[col.name] = col.nullable && col.default === null;
    }
    setInsertModal({
      resultIndex,
      schema: analysis.schema,
      table: analysis.table,
      columns: analysis.tableSchema.columns,
      values,
      nulls,
    });
  }

  async function submitQueryResultInsert() {
    if (!insertModal) return;
    const { resultIndex, schema, table, columns, values, nulls } = insertModal;
    const insertCols: string[] = [];
    const insertVals: string[] = [];
    for (const col of columns) {
      const isNull = nulls[col.name] ?? false;
      const raw = values[col.name] ?? "";
      if (col.is_auto_increment && raw.trim() === "") continue;
      insertCols.push(quoteSqlIdent(col.name, driver));
      insertVals.push(isNull ? "NULL" : formatEditLiteral(raw, col, driver));
    }
    const qualified = qualifyTableName(driver, schema, table);
    const insertSql =
      insertCols.length === 0
        ? `INSERT INTO ${qualified} DEFAULT VALUES`
        : `INSERT INTO ${qualified} (${insertCols.join(", ")}) VALUES (${insertVals.join(", ")})`;

    setInsertingRow(true);
    setError("");
    try {
      await api.executeSql(sessionId, database, insertSql, 1);
      setInsertModal(null);
      notify?.("success", `Inserted record into ${table}.`);
      await refreshQueryResult(resultIndex);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setInsertingRow(false);
    }
  }

  async function refreshQueryResult(resultIndex: number) {
    const origStatement = response?.results[resultIndex]?.statement;
    if (!origStatement) return;
    const reqId = ++refreshSeqRef.current;
    setRefreshingResultIndex(resultIndex);
    setError("");
    try {
      const refreshed = await api.executeSql(sessionId, database, origStatement, maxRows);
      if (refreshSeqRef.current !== reqId) return;
      const updatedResult = refreshed.results[0];
      if (updatedResult) {
        setResponse((prev) => {
          if (!prev) return prev;
          const nextResults = [...prev.results];
          nextResults[resultIndex] = updatedResult;
          return { ...prev, results: nextResults };
        });
        setPendingByResult((prev) => ({ ...prev, [resultIndex]: 0 }));
        setSelectedRowsByResult((prev) => {
          const next = { ...prev };
          delete next[resultIndex];
          return next;
        });
        setLastRefreshByResult((prev) => ({
          ...prev,
          [resultIndex]: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          }),
        }));
      }
    } catch (caught) {
      if (refreshSeqRef.current === reqId) {
        setError(errorMessage(caught));
      }
    } finally {
      if (refreshSeqRef.current === reqId) {
        setRefreshingResultIndex(null);
      }
    }
  }

  function stopQueryOperation() {
    runSeqRef.current += 1;
    refreshSeqRef.current += 1;
    stopApplyRef.current = true;
    setRunning(false);
    setRefreshingResultIndex(null);
    notify?.("info", "Stopped current query operation.");
  }

  async function executeConfirmedResultUpdate() {
    if (!confirmResultUpdate) return;
    const { resultIndex, kind, statements, targetLabel } = confirmResultUpdate;
    stopApplyRef.current = false;
    setApplyingResultUpdate(true);
    setError("");
    try {
      let totalAffected = 0;
      let zeroAffectedCount = 0;
      let stoppedEarly = false;
      for (const stmt of statements) {
        if (stopApplyRef.current) {
          stoppedEarly = true;
          break;
        }
        const execRes = await api.executeSql(sessionId, database, stmt, 1);
        const affected = execRes.results.reduce((acc, r) => acc + (r.rows_affected ?? 0), 0);
        totalAffected += affected;
        if (affected === 0) zeroAffectedCount++;
      }

      setConfirmResultUpdate(null);

      if (stoppedEarly) {
        notify?.("info", `Stopped after ${totalAffected} affected row(s).`);
      } else if (kind === "delete") {
        setSelectedRowsByResult((prev) => {
          const next = { ...prev };
          delete next[resultIndex];
          return next;
        });
        notify?.(
          "info",
          `Deleted ${totalAffected || statements.length} row(s) from ${targetLabel}.`,
        );
      } else {
        resultGridRefs.current.get(resultIndex)?.applyPendingChanges();
        setPendingByResult((prev) => ({ ...prev, [resultIndex]: 0 }));
        notify?.(
          zeroAffectedCount > 0 ? "info" : "success",
          zeroAffectedCount > 0
            ? `Updated ${totalAffected} row(s) in ${targetLabel}; ${zeroAffectedCount} statement(s) matched 0 rows.`
            : `Updated ${totalAffected || statements.length} row(s) in ${targetLabel}.`,
        );
      }

      await refreshQueryResult(resultIndex);
    } catch (caught) {
      setError(errorMessage(caught));
      setConfirmResultUpdate(null);
    } finally {
      setApplyingResultUpdate(false);
    }
  }

  async function run() {
    if (running) return;
    if (!sql.trim()) {
      setError("Nothing to execute.");
      return;
    }
    const sqlToRun = autoPretty ? applyFormat() : sql;
    const reqId = ++runSeqRef.current;
    setRunning(true);
    setError("");
    try {
      const result = await api.executeSql(sessionId, database, sqlToRun, maxRows);
      if (runSeqRef.current !== reqId) return;
      setResponse(result);
      setPendingByResult({});
      setSelectedRowsByResult({});
      setGridSelectedRowCountByResult({});
      setPageByResult({});
      const ts = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const refreshMap: Record<number, string> = {};
      result.results.forEach((_, idx) => {
        refreshMap[idx] = ts;
      });
      setLastRefreshByResult(refreshMap);
      if (/\b(CREATE|ALTER|DROP|RENAME)\b/i.test(sqlToRun)) {
        setMetaTick((t) => t + 1);
        onSchemaChanged?.();
      }
    } catch (caught) {
      if (runSeqRef.current === reqId) setError(errorMessage(caught));
    } finally {
      if (runSeqRef.current === reqId) setRunning(false);
    }
  }

  async function exportStatementResult(result: StatementResult, index: number) {
    const fmtMeta =
      RESULT_EXPORT_FORMATS.find((item) => item.format === exportFormat) ??
      RESULT_EXPORT_FORMATS[0];
    try {
      const targetPath = await save({
        title: "Export Query Result",
        defaultPath: `query_result_${index + 1}.${fmtMeta.extension}`,
        filters: [
          {
            name: fmtMeta.filterName,
            extensions: [fmtMeta.extension],
          },
        ],
      });
      if (!targetPath) return;
      const bytes = exportResultToBytes(
        result,
        exportFormat,
        `Result_${index + 1}`,
      );
      await api.writeBinaryFile(targetPath, Array.from(bytes));
      notify?.(
        "success",
        `Exported ${result.rows.length} rows to ${targetPath}`,
      );
    } catch (caught) {
      const msg = errorMessage(caught);
      setError(msg);
      notify?.("error", msg);
    }
  }

  const updateAutocomplete = useCallback(
    (nextSql: string, offset: number, force = false) => {
      const res = getSqlCompletions({
        sql: nextSql,
        cursorOffset: offset,
        driver,
        databases,
        schemas: knownSchemas,
        objects: dbObjects,
        schemaCache,
        force,
      });
      setAcResult(res);
      setAcIndex(0);
      if (res && editorRef.current) {
        const el = editorRef.current;
        const before = nextSql.slice(0, offset);
        const linesBefore = before.split("\n");
        const lineIdx = linesBefore.length - 1;
        const colIdx = linesBefore[lineIdx].length;
        const top = Math.max(
          28,
          Math.min(el.clientHeight + 6, (lineIdx + 1) * 20.6 - el.scrollTop + 14),
        );
        const left = Math.max(
          48,
          Math.min(Math.max(48, el.clientWidth - 330), colIdx * 7.5 - el.scrollLeft + 52),
        );
        setAcPos({ top, left });
      }
    },
    [driver, databases, knownSchemas, dbObjects, schemaCache],
  );

  function acceptCompletion(item: CompletionItem) {
    if (!acResult) return;
    const before = sql.slice(0, acResult.replaceStart);
    const after = sql.slice(acResult.replaceEnd);
    const nextSql = `${before}${item.insertText}${after}`;
    const caret = item.insertText.endsWith("()")
      ? before.length + item.insertText.length - 1
      : before.length + item.insertText.length;

    setSql(nextSql);
    setAcResult(null);
    setCursorOffset(caret);
    requestAnimationFrame(() => {
      const el = editorRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(caret, caret);
      }
    });
  }

  function onEditorKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.ctrlKey && event.code === "Space") {
      event.preventDefault();
      updateAutocomplete(sql, event.currentTarget.selectionStart ?? cursorOffset, true);
      return;
    }
    if (acResult && acResult.items.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setAcIndex((prev) => (prev + 1) % acResult.items.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setAcIndex((prev) =>
          (prev - 1 + acResult.items.length) % acResult.items.length,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        acceptCompletion(acResult.items[acIndex] ?? acResult.items[0]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setAcResult(null);
        return;
      }
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void run();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveCurrentQuery(false);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      applyFormat();
      return;
    }
    if (event.key === "F12") {
      event.preventDefault();
      handleGoToDeclaration();
      return;
    }
    if (event.key === "F2") {
      event.preventDefault();
      openRename();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const textarea = event.currentTarget;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const next = `${sql.slice(0, start)}  ${sql.slice(end)}`;
      setSql(next);
      requestAnimationFrame(() => {
        textarea.selectionStart = textarea.selectionEnd = start + 2;
      });
    }
  }

  return (
    <div className="tab-content">
      <div className="editor-toolbar">
        <button
          className="btn primary"
          onClick={() => void run()}
          disabled={running}
          title="Execute SQL statements (Cmd/Ctrl+Enter)"
        >
          {running ? <span className="spinner" /> : <IconPlay size={12} />}
          {running ? "Running…" : "Run"}
        </button>
        <button
          className="btn sm"
          onClick={() => applyFormat()}
          title="Format SQL (Shift+Cmd/Ctrl+F)"
        >
          <IconFormat size={12} /> Pretty
        </button>
        <button
          className="btn sm"
          onClick={() => saveCurrentQuery(false)}
          title="Save query to this connection (Cmd/Ctrl+S)"
        >
          {currentQueryName ? `Save (${currentQueryName})` : "Save"}
        </button>
        {currentQueryId ? (
          <button
            className="btn sm ghost"
            onClick={() => saveCurrentQuery(true)}
            title="Save a copy with a new name"
          >
            Save As
          </button>
        ) : null}
        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontSize: 11.5,
            color: "var(--text-dim)",
            cursor: "pointer",
          }}
          title="Automatically format SQL before running"
        >
          <input
            type="checkbox"
            checked={autoPretty}
            onChange={(e) => setAutoPretty(e.target.checked)}
          />
          Auto Pretty
        </label>
        <span className="toolbar-label">
          <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>Enter</kbd> · <kbd>Ctrl</kbd>+<kbd>Space</kbd>
        </span>
        <span className="chip" title="Schema context active for syntax highlight & autocomplete">
          {driver.toUpperCase()} · {knownTableNames.size} tbl · {knownColumnNames.size} col
        </span>
        <button
          className="btn sm ghost"
          onClick={() => setMetaTick((t) => t + 1)}
          title="Refresh tables & columns for autocomplete"
        >
          <IconRefresh size={12} />
        </button>
        <div className="spacer" />
        <div className="inline">
          <IconDatabase size={14} />
          <select
            className="select"
            value={database}
            onChange={(event) => setDatabase(event.target.value)}
            title="Database for this query"
          >
            {databases.length === 0 ? (
              <option value={database}>{database}</option>
            ) : null}
            {databases.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <select
          className="select"
          value={maxRows}
          onChange={(event) => setMaxRows(Number(event.target.value))}
          title="Maximum rows per statement"
        >
          {[1000, 10000, 50000, 100000].map((value) => (
            <option key={value} value={value}>
              max {value.toLocaleString()} rows
            </option>
          ))}
        </select>
        <button
          className="btn sm ghost"
          onClick={() => {
            setResponse(null);
            setError("");
          }}
          title="Clear results"
        >
          <IconTrash size={13} /> Clear results
        </button>
      </div>

      <div className="editor-wrap">
        <div className="editor-gutter" ref={gutterRef} aria-hidden="true">
          {Array.from({ length: lines }, (_, index) => (
            <div key={index}>{index + 1}</div>
          ))}
        </div>
        <div className="editor-code-stage">
          <pre ref={highlightRef} className="sql-highlight" aria-hidden="true">
            {highlightTokens.map((tok, idx) =>
              tok.kind === "plain" || tok.kind === "ident" ? (
                tok.text
              ) : (
                <span key={idx} className={`tok-${tok.kind}`}>
                  {tok.text}
                </span>
              ),
            )}
            {sql.endsWith("\n") ? "\n" : ""}
          </pre>
          <textarea
            ref={editorRef}
            className="sql-editor"
            value={sql}
            spellCheck={false}
            onChange={(event) => {
              const nextVal = event.target.value;
              const pos = event.currentTarget.selectionStart ?? 0;
              setSql(nextVal);
              setCursorOffset(pos);
              const ch = pos > 0 ? nextVal[pos - 1] : "";
              if (/[A-Za-z0-9_.]/.test(ch)) {
                updateAutocomplete(nextVal, pos, ch === ".");
              } else {
                setAcResult(null);
              }
            }}
            onClick={(event) => {
              setCursorOffset(event.currentTarget.selectionStart ?? 0);
              setAcResult(null);
            }}
            onBlur={() => {
              window.setTimeout(() => setAcResult(null), 120);
            }}
            onKeyUp={(event) =>
              setCursorOffset(event.currentTarget.selectionStart ?? 0)
            }
            onSelect={(event) =>
              setCursorOffset(event.currentTarget.selectionStart ?? 0)
            }
            onKeyDown={onEditorKeyDown}
            onScroll={(event) => {
              if (gutterRef.current) {
                gutterRef.current.scrollTop = event.currentTarget.scrollTop;
              }
              if (highlightRef.current) {
                highlightRef.current.scrollTop = event.currentTarget.scrollTop;
                highlightRef.current.scrollLeft = event.currentTarget.scrollLeft;
              }
            }}
            aria-label="SQL editor"
          />
        </div>

        {acResult && acResult.items.length > 0 ? (
          <div
            className="sql-autocomplete"
            style={{ top: acPos.top, left: acPos.left }}
          >
            <div className="sql-ac-list">
              {acResult.items.map((item, idx) => (
                <div
                  key={`${item.kind}-${item.label}-${idx}`}
                  className={`sql-ac-item${idx === acIndex ? " active" : ""}`}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    acceptCompletion(item);
                  }}
                >
                  <span className={`sql-ac-badge ${item.kind}`}>{item.kind}</span>
                  <span className="sql-ac-label">{item.label}</span>
                  {item.detail ? (
                    <span className="sql-ac-detail">{item.detail}</span>
                  ) : null}
                </div>
              ))}
            </div>
            <div className="sql-ac-foot">
              ↑/↓ select · Enter/Tab accept · Esc close · Ctrl+Space
            </div>
          </div>
        ) : null}
      </div>

      {/* Code Insight Bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "5px 12px",
          borderTop: "1px solid var(--border-soft)",
          borderBottom: "1px solid var(--border-soft)",
          background: "var(--bg-elevated)",
          fontSize: 11.5,
          flexWrap: "wrap",
        }}
      >
        {symbolInfo ? (
          <span className="truncate" style={{ maxWidth: 480 }}>
            <strong style={{ color: "var(--accent)" }}>{symbolInfo.title}</strong>{" "}
            <span style={{ color: "var(--text-dim)" }}>({symbolInfo.subtitle})</span>{" "}
            <span style={{ color: "var(--text-faint)" }}>: {symbolInfo.detail}</span>
          </span>
        ) : (
          <span style={{ color: "var(--text-faint)" }}>
            Code Insight: place cursor on a table, alias, CTE, or keyword
          </span>
        )}
        {insightNotice ? (
          <span style={{ color: "var(--warn)" }}>{insightNotice}</span>
        ) : null}
        <div style={{ flex: 1 }} />
        {renameOpen ? (
          <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
            <input
              className="input"
              style={{ height: 24, width: 140, fontSize: 11.5 }}
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") applyRename();
                if (e.key === "Escape") setRenameOpen(false);
              }}
              autoFocus
            />
            <button
              className="btn sm primary"
              onClick={applyRename}
              title="Apply symbol rename"
            >
              Apply
            </button>
            <button
              className="btn sm ghost"
              onClick={() => setRenameOpen(false)}
              title="Cancel symbol rename"
            >
              Cancel
            </button>
          </span>
        ) : (
          <>
            <button
              className="btn sm ghost"
              onClick={handleGoToDeclaration}
              title="Go to local CTE/alias/table declaration (F12)"
            >
              Go to Decl (F12)
            </button>
            <button
              className="btn sm ghost"
              onClick={openRename}
              title="Rename symbol across script (F2)"
            >
              Rename (F2)
            </button>
          </>
        )}
        <button
          className={`btn sm${diagnostics.length > 0 ? "" : " ghost"}`}
          onClick={() => setShowDiagnostics((v) => !v)}
          style={{
            color: diagnostics.some((d) => d.severity === "error")
              ? "var(--danger)"
              : diagnostics.length > 0
                ? "var(--warn)"
                : "var(--ok)",
          }}
          title="Toggle SQL diagnostics"
        >
          {diagnostics.filter((d) => d.severity === "error").length} err ·{" "}
          {diagnostics.filter((d) => d.severity === "warning").length} warn
        </button>
      </div>

      {showDiagnostics && diagnostics.length > 0 ? (
        <div
          style={{
            maxHeight: 110,
            overflow: "auto",
            borderBottom: "1px solid var(--border-soft)",
            background: "var(--panel)",
            padding: "4px 12px",
            fontSize: 11.5,
          }}
        >
          {diagnostics.map((diag, idx) => (
            <div
              key={idx}
              onClick={() => jumpToOffset(diag.offset)}
              style={{
                cursor: "pointer",
                padding: "2px 0",
                color:
                  diag.severity === "error" ? "var(--danger)" : "var(--warn)",
              }}
            >
              Ln {diag.line}, Col {diag.column} [{diag.severity.toUpperCase()}]:{" "}
              {diag.message}
            </div>
          ))}
        </div>
      ) : null}

      <div className="results">
        {error ? (
          <div style={{ padding: 12 }}>
            <Notice kind="error">{error}</Notice>
          </div>
        ) : null}

        {!response && !error && !running ? (
          <div className="empty-panel">
            <IconTerminal size={26} />
            <div>Results appear here after you run a statement.</div>
          </div>
        ) : null}

        {response && response.results.length === 0 ? (
          <div className="empty-panel">The script did not produce any statement.</div>
        ) : null}

        {response?.results.map((result, index) => {
          const analysis = resultAnalyses[index];
          const pendingCount = pendingByResult[index] ?? 0;
          const slice = getResultPageSlice(result, index);
          return (
            <div className="result-block" key={index}>
              <div className="result-head">
                <span className="badge">
                  {result.columns.length > 0 ? "RESULT" : "OK"} {index + 1}
                </span>
                {result.columns.length > 0 && analysis ? (
                  analysis.editable ? (
                    <span
                      className="badge result-edit-badge"
                      title={`Editable target: ${analysis.schema ? `${analysis.schema}.` : ""}${analysis.table} (${analysis.resolvedKey.label})`}
                    >
                      Editable · {analysis.table} ({analysis.resolvedKey.label})
                    </span>
                  ) : (
                    <span
                      className="badge result-ro-badge"
                      title={analysis.reason}
                    >
                      Read-only
                    </span>
                  )
                ) : null}
                <span className="sql-preview" title={result.statement}>
                  {result.statement.replace(/\s+/g, " ").trim()}
                </span>
                <span>
                  {result.columns.length > 0
                    ? `${result.rows.length} row${result.rows.length === 1 ? "" : "s"}`
                    : `${result.rows_affected} affected`}
                </span>
                <span>{result.elapsed_ms} ms</span>
                {result.truncated ? <span className="badge">truncated</span> : null}
                {result.columns.length > 0 && pendingCount > 0 ? (
                  <button
                    className="btn sm primary"
                    style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                    onClick={() => requestApplyQueryResult(index)}
                    disabled={applyingResultUpdate}
                    title="Apply pending cell edits to database"
                  >
                    Apply ({pendingCount})
                  </button>
                ) : null}
                {result.columns.length > 0 ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <select
                      className="select"
                      style={{ height: 22, fontSize: 11 }}
                      value={exportFormat}
                      onChange={(e) =>
                        setExportFormat(e.target.value as ResultExportFormat)
                      }
                      title="Select spreadsheet or text export format"
                    >
                      {RESULT_EXPORT_FORMATS.map((f) => (
                        <option key={f.format} value={f.format}>
                          {f.label}
                        </option>
                      ))}
                    </select>
                    <button
                      className="btn sm"
                      style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                      onClick={() => void exportStatementResult(result, index)}
                      title="Export query result table"
                    >
                      <IconExport size={11} /> Export
                    </button>
                  </span>
                ) : null}
              </div>
              {result.columns.length > 0 ? (
                <>
                  <DataGrid
                    ref={(el) => {
                      if (el) resultGridRefs.current.set(index, el);
                      else resultGridRefs.current.delete(index);
                    }}
                    columns={result.columns}
                    rows={slice.pageRows}
                    editable={Boolean(analysis?.editable)}
                    selectable={Boolean(analysis?.editable)}
                    selectedRows={selectedRowsByResult[index]}
                    onToggleRow={(rowIndex) =>
                      setSelectedRowsByResult((prev) => {
                        const nextSet = new Set(prev[index] ?? []);
                        if (nextSet.has(rowIndex)) nextSet.delete(rowIndex);
                        else nextSet.add(rowIndex);
                        return { ...prev, [index]: nextSet };
                      })
                    }
                    onToggleAllRows={() =>
                      setSelectedRowsByResult((prev) => {
                        const cur = prev[index] ?? new Set<number>();
                        const nextSet =
                          cur.size === slice.pageRows.length
                            ? new Set<number>()
                            : new Set(slice.pageRows.map((_, idx) => idx));
                        return { ...prev, [index]: nextSet };
                      })
                    }
                    hideEditActions={true}
                    onSelectionRowCountChange={(count) =>
                      setGridSelectedRowCountByResult((prev) =>
                        prev[index] === count ? prev : { ...prev, [index]: count },
                      )
                    }
                    rowNumberOffset={slice.pageOffset}
                    keyColumnIndices={
                      analysis?.editable ? analysis.resolvedKey.indices : undefined
                    }
                    keyKindLabel={
                      analysis?.editable
                        ? analysis.resolvedKey.kind === "pk"
                          ? "PK"
                          : "KEY"
                        : undefined
                    }
                    readOnlyColumnIndices={
                      analysis?.editable ? analysis.readOnlyColumnIndices : undefined
                    }
                    onPendingCountChange={(count) =>
                      setPendingByResult((prev) =>
                        prev[index] === count ? prev : { ...prev, [index]: count },
                      )
                    }
                    onRequestApply={() => requestApplyQueryResult(index)}
                    onNotify={notify}
                  />
                  <GridFooterBar
                    canAdd={Boolean(
                      analysis?.editable &&
                        !running &&
                        !applyingResultUpdate &&
                        refreshingResultIndex !== index,
                    )}
                    canDelete={Boolean(
                      analysis?.editable &&
                        ((selectedRowsByResult[index]?.size ?? 0) > 0 ||
                          (gridSelectedRowCountByResult[index] ?? 0) > 0) &&
                        !running &&
                        !applyingResultUpdate &&
                        refreshingResultIndex !== index,
                    )}
                    canApply={Boolean(
                      analysis?.editable && pendingCount > 0 && !applyingResultUpdate,
                    )}
                    canDiscard={Boolean(pendingCount > 0 && !applyingResultUpdate)}
                    canRefresh={!running && refreshingResultIndex !== index}
                    canStop={
                      running ||
                      refreshingResultIndex === index ||
                      applyingResultUpdate
                    }
                    pendingCount={pendingCount}
                    deleteCount={
                      (selectedRowsByResult[index]?.size ?? 0) ||
                      (gridSelectedRowCountByResult[index] ?? 0)
                    }
                    sqlPreview={result.statement.replace(/\s+/g, " ").trim()}
                    metaText={`Rows ${slice.from}-${slice.to} of ${slice.totalRows.toLocaleString()} (Page ${slice.page}/${slice.totalPages}) | Last Refresh: ${lastRefreshByResult[index] ?? "-"} | ${result.elapsed_ms} ms${result.truncated ? " · truncated" : ""}`}
                    onAdd={() => openInsertForQueryResult(index)}
                    onDelete={() => requestDeleteQueryResult(index)}
                    onApply={() => requestApplyQueryResult(index)}
                    onDiscard={() =>
                      resultGridRefs.current.get(index)?.discardPendingChanges()
                    }
                    onRefresh={() => void refreshQueryResult(index)}
                    onStop={stopQueryOperation}
                    rightSlot={
                      <GridPagerControls
                        page={slice.page}
                        totalPages={slice.totalPages}
                        limit={slice.limit}
                        disabled={running || refreshingResultIndex === index}
                        hasNext={slice.page < slice.totalPages}
                        canGoLast={slice.page < slice.totalPages}
                        onPageChange={(nextPage) => {
                          setPageByResult((prev) => ({ ...prev, [index]: nextPage }));
                          setSelectedRowsByResult((prev) => {
                            const next = { ...prev };
                            delete next[index];
                            return next;
                          });
                        }}
                        onLimitChange={(nextLimit) => {
                          savePageLimit(nextLimit);
                          setDefaultPageLimit(nextLimit);
                          setLimitByResult((prev) => ({ ...prev, [index]: nextLimit }));
                          setPageByResult((prev) => ({ ...prev, [index]: 1 }));
                          setSelectedRowsByResult((prev) => {
                            const next = { ...prev };
                            delete next[index];
                            return next;
                          });
                        }}
                      />
                    }
                  />
                </>
              ) : (
                <div className="result-message">
                  Statement executed successfully. {result.rows_affected} row
                  {result.rows_affected === 1 ? "" : "s"} affected.
                </div>
              )}
            </div>
          );
        })}

        {response ? (
          <div className="pager" style={{ borderTop: "none" }}>
            <span>
              {response.results.length} statement
              {response.results.length === 1 ? "" : "s"}
            </span>
            <div className="spacer" style={{ flex: 1 }} />
            <span>Total {response.elapsed_ms} ms</span>
          </div>
        ) : null}
      </div>

      {saveModalOpen ? (
        <Modal
          title="Save Query to Connection"
          onClose={() => setSaveModalOpen(false)}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setSaveModalOpen(false)}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={submitSaveQuery}
                disabled={!saveNameDraft.trim()}
              >
                Save Query
              </button>
            </>
          }
        >
          <label style={{ fontSize: 12 }}>
            Query Name
            <input
              className="input"
              style={{ width: "100%", marginTop: 4 }}
              placeholder="e.g. Monthly Revenue Report"
              value={saveNameDraft}
              onChange={(e) => setSaveNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitSaveQuery();
              }}
              autoFocus
            />
          </label>
        </Modal>
      ) : null}
      {insertModal ? (
        <Modal
          title={`Add Record to ${insertModal.table}`}
          onClose={() => {
            if (!insertingRow) setInsertModal(null);
          }}
          footer={
            <>
              <button
                className="btn ghost"
                onClick={() => setInsertModal(null)}
                disabled={insertingRow}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void submitQueryResultInsert()}
                disabled={insertingRow}
              >
                {insertingRow ? "Inserting…" : "Insert Record"}
              </button>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {insertModal.columns.map((col) => {
              const isNull = insertModal.nulls[col.name] ?? false;
              return (
                <div key={col.name} className="field">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <label>
                      {col.name}{" "}
                      <span className="muted" style={{ fontSize: 11 }}>
                        ({col.raw_type || col.data_type}
                        {col.is_primary_key ? " · PK" : ""}
                        {col.is_auto_increment ? " · auto" : ""})
                      </span>
                    </label>
                    {col.nullable ? (
                      <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11 }}>
                        <input
                          type="checkbox"
                          checked={isNull}
                          onChange={(e) =>
                            setInsertModal((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    nulls: { ...prev.nulls, [col.name]: e.target.checked },
                                  }
                                : prev,
                            )
                          }
                        />
                        NULL
                      </label>
                    ) : null}
                  </div>
                  <input
                    className="input mono"
                    value={isNull ? "" : (insertModal.values[col.name] ?? "")}
                    disabled={isNull}
                    placeholder={
                      col.is_auto_increment
                        ? "(auto)"
                        : isNull
                          ? "NULL"
                          : (col.default ?? "")
                    }
                    onChange={(e) =>
                      setInsertModal((prev) =>
                        prev
                          ? {
                              ...prev,
                              values: { ...prev.values, [col.name]: e.target.value },
                            }
                          : prev,
                      )
                    }
                  />
                </div>
              );
            })}
          </div>
        </Modal>
      ) : null}

      {confirmResultUpdate ? (
        <ConfirmDialog
          title={confirmResultUpdate.title}
          message={confirmResultUpdate.message}
          sqlPreview={confirmResultUpdate.statements}
          confirmLabel={
            confirmResultUpdate.kind === "delete"
              ? `Delete (${confirmResultUpdate.statements.length})`
              : `Apply (${confirmResultUpdate.statements.length})`
          }
          danger={confirmResultUpdate.danger}
          busy={applyingResultUpdate}
          onConfirm={() => void executeConfirmedResultUpdate()}
          onCancel={() => setConfirmResultUpdate(null)}
        />
      ) : null}
    </div>
  );
}
