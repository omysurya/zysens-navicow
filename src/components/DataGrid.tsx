import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Cell, QueryColumn } from "../types";
import { formatSelectionToTsv, parseClipboardTsv } from "../lib/gridEditSafety";
import {
  IconCheck,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconStop,
  IconX,
} from "./Icons";

export function cellClass(cell: Cell): string {
  switch (cell.kind) {
    case "null":
      return "cell-null";
    case "bool":
      return "cell-bool";
    case "int":
    case "float":
      return "cell-num";
    case "bytes":
      return "cell-bytes";
    case "json":
      return "cell-json";
    default:
      return "";
  }
}

export function cellLabel(cell: Cell): string {
  switch (cell.kind) {
    case "null":
      return "NULL";
    case "bytes":
      return cell.text || "(empty)";
    case "text":
      return cell.text || "(empty)";
    default:
      return cell.text;
  }
}

interface DataGridRef {
  hasPendingChanges: () => boolean;
  getPendingChanges: () => Array<{
    rowIndex: number;
    cellIndex: number;
    newValue: string;
  }>;
  getSelectedRowIndices: () => number[];
  applyPendingChanges: () => void;
  discardPendingChanges: () => void;
}

interface CellSelection {
  anchorRow: number;
  anchorCol: number;
  focusRow: number;
  focusCol: number;
}

function normalizeSelection(sel: CellSelection | null): {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
} | null {
  if (!sel) return null;
  return {
    minRow: Math.min(sel.anchorRow, sel.focusRow),
    maxRow: Math.max(sel.anchorRow, sel.focusRow),
    minCol: Math.min(sel.anchorCol, sel.focusCol),
    maxCol: Math.max(sel.anchorCol, sel.focusCol),
  };
}

const DataGrid = forwardRef<
  DataGridRef,
  {
    columns: QueryColumn[];
    rows: Cell[][];
    emptyText?: string;
    editable?: boolean;
    selectable?: boolean;
    selectedRows?: Set<number>;
    onToggleRow?: (rowIndex: number) => void;
    onToggleAllRows?: () => void;
    onPendingCountChange?: (count: number) => void;
    onRequestApply?: () => void;
    hideEditActions?: boolean;
    onSelectionRowCountChange?: (count: number) => void;
    rowNumberOffset?: number;
    keyColumnIndices?: Set<number>;
    keyKindLabel?: string;
    readOnlyColumnIndices?: Set<number>;
    onNotify?: (kind: "success" | "error" | "info", message: string) => void;
  }
>(
  (
    {
      columns,
      rows,
      emptyText = "No rows returned.",
      editable = false,
      selectable = false,
      selectedRows,
      onToggleRow,
      onToggleAllRows,
      onPendingCountChange,
      onRequestApply,
      hideEditActions = false,
      onSelectionRowCountChange,
      rowNumberOffset = 0,
      keyColumnIndices,
      keyKindLabel = "PK",
      readOnlyColumnIndices,
      onNotify,
    },
    ref,
  ) => {
    const [edits, setEdits] = useState<Map<string, string>>(() => new Map());
    const [editingCell, setEditingCell] = useState<{
      rowIndex: number;
      cellIndex: number;
    } | null>(null);
    const [draftValue, setDraftValue] = useState("");
    const [selection, setSelection] = useState<CellSelection | null>(null);
    const [bulkValue, setBulkValue] = useState("");
    const [statusHint, setStatusHint] = useState("");
    const isDraggingRef = useRef(false);
    const scrollRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
      setEdits(new Map());
      setEditingCell(null);
      setSelection(null);
      setBulkValue("");
      setStatusHint("");
      onPendingCountChange?.(0);
    }, [rows, onPendingCountChange]);

    const clearSelection = useCallback(() => {
      setSelection(null);
      setBulkValue("");
      setStatusHint("");
    }, []);

    useEffect(() => {
      const stopDrag = () => {
        isDraggingRef.current = false;
      };
      window.addEventListener("mouseup", stopDrag);
      return () => window.removeEventListener("mouseup", stopDrag);
    }, []);

    useEffect(() => {
      if (!selection || editingCell) return;
      const onWinKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.preventDefault();
          clearSelection();
        }
      };
      window.addEventListener("keydown", onWinKeyDown);
      return () => window.removeEventListener("keydown", onWinKeyDown);
    }, [selection, editingCell, clearSelection]);

    useEffect(() => {
      if (!selection || !scrollRef.current) return;
      const td = scrollRef.current.querySelector<HTMLElement>(
        `td[data-cell="${selection.focusRow}-${selection.focusCol}"]`,
      );
      td?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [selection?.focusRow, selection?.focusCol]);

    const cellKey = (rowIndex: number, cellIndex: number) =>
      `${rowIndex}-${cellIndex}`;

    const applyBatchCellEdits = useCallback(
      (updates: Array<{ rowIndex: number; cellIndex: number; value: string }>) => {
        if (!editable || updates.length === 0) return { applied: 0, skippedReadOnly: 0 };
        let applied = 0;
        let skippedReadOnly = 0;

        setEdits((prev) => {
          const next = new Map(prev);
          for (const item of updates) {
            if (
              item.rowIndex < 0 ||
              item.rowIndex >= rows.length ||
              item.cellIndex < 0 ||
              item.cellIndex >= columns.length
            ) {
              continue;
            }
            if (readOnlyColumnIndices?.has(item.cellIndex)) {
              skippedReadOnly++;
              continue;
            }
            const key = cellKey(item.rowIndex, item.cellIndex);
            const origCell = rows[item.rowIndex]?.[item.cellIndex];
            const origText = origCell
              ? origCell.kind === "null"
                ? "NULL"
                : origCell.text
              : "";
            if (item.value === origText) {
              next.delete(key);
            } else {
              next.set(key, item.value);
            }
            applied++;
          }
          onPendingCountChange?.(next.size);
          return next;
        });

        return { applied, skippedReadOnly };
      },
      [editable, rows, columns.length, readOnlyColumnIndices, onPendingCountChange],
    );

    const commitEdit = useCallback(
      (rowIndex: number, cellIndex: number, value: string) => {
        applyBatchCellEdits([{ rowIndex, cellIndex, value }]);
        setEditingCell(null);
      },
      [applyBatchCellEdits],
    );

    const getCellValue = useCallback(
      (rowIndex: number, cellIndex: number): string => {
        const edit = edits.get(cellKey(rowIndex, cellIndex));
        if (edit !== undefined) return edit;
        const cell = rows[rowIndex]?.[cellIndex];
        return cell ? cellLabel(cell) : "";
      },
      [edits, rows],
    );

    const hasPendingChanges = useCallback(() => edits.size > 0, [edits]);

    const getPendingChanges = useCallback((): Array<{
      rowIndex: number;
      cellIndex: number;
      newValue: string;
    }> => {
      const changes: Array<{
        rowIndex: number;
        cellIndex: number;
        newValue: string;
      }> = [];
      edits.forEach((value, key) => {
        const [ri, ci] = key.split("-").map(Number);
        changes.push({ rowIndex: ri, cellIndex: ci, newValue: value });
      });
      return changes;
    }, [edits]);

    const applyPendingChanges = useCallback(() => {
      setEdits(new Map());
      setEditingCell(null);
      onPendingCountChange?.(0);
    }, [onPendingCountChange]);

    const discardPendingChanges = useCallback(() => {
      setEdits(new Map());
      setEditingCell(null);
      setStatusHint("");
      onPendingCountChange?.(0);
    }, [onPendingCountChange]);

    const norm = useMemo(() => normalizeSelection(selection), [selection]);

    useEffect(() => {
      if (!onSelectionRowCountChange) return;
      if (!norm) {
        onSelectionRowCountChange(0);
      } else {
        onSelectionRowCountChange(Math.max(0, norm.maxRow - norm.minRow + 1));
      }
    }, [norm, onSelectionRowCountChange]);

    const getSelectedRowIndices = useCallback((): number[] => {
      if (!norm) return [];
      const out: number[] = [];
      for (let r = norm.minRow; r <= norm.maxRow; r++) {
        if (r >= 0 && r < rows.length) out.push(r);
      }
      return out;
    }, [norm, rows.length]);

    useImperativeHandle(
      ref,
      () => ({
        hasPendingChanges,
        getPendingChanges,
        getSelectedRowIndices,
        applyPendingChanges,
        discardPendingChanges,
      }),
      [
        hasPendingChanges,
        getPendingChanges,
        getSelectedRowIndices,
        applyPendingChanges,
        discardPendingChanges,
      ],
    );

    const pasteMatrixAtSelection = useCallback(
      (rawText: string) => {
        if (!editable || !norm) return;
        const matrix = parseClipboardTsv(rawText);
        if (matrix.length === 0) return;

        const selectedRowsCount = norm.maxRow - norm.minRow + 1;
        const selectedColsCount = norm.maxCol - norm.minCol + 1;
        const totalSelected = selectedRowsCount * selectedColsCount;
        const updates: Array<{ rowIndex: number; cellIndex: number; value: string }> = [];

        if (matrix.length === 1 && matrix[0].length === 1 && totalSelected > 1) {
          const singleVal = matrix[0][0];
          for (let r = norm.minRow; r <= norm.maxRow; r++) {
            for (let c = norm.minCol; c <= norm.maxCol; c++) {
              updates.push({ rowIndex: r, cellIndex: c, value: singleVal });
            }
          }
          const { applied, skippedReadOnly } = applyBatchCellEdits(updates);
          const msg =
            skippedReadOnly > 0
              ? `Filled ${applied} cell(s) (${skippedReadOnly} read-only skipped)`
              : `Filled ${applied} cell(s) from clipboard`;
          setStatusHint(msg);
          return;
        }

        const pasteRows = Math.min(matrix.length, rows.length - norm.minRow);
        let maxPasteCols = 0;
        for (let dr = 0; dr < pasteRows; dr++) {
          const rowVals = matrix[dr];
          const colsInRow = Math.min(rowVals.length, columns.length - norm.minCol);
          if (colsInRow > maxPasteCols) maxPasteCols = colsInRow;
          for (let dc = 0; dc < colsInRow; dc++) {
            updates.push({
              rowIndex: norm.minRow + dr,
              cellIndex: norm.minCol + dc,
              value: rowVals[dc],
            });
          }
        }

        if (updates.length === 0) return;
        const { applied, skippedReadOnly } = applyBatchCellEdits(updates);
        if (pasteRows > 0 && maxPasteCols > 0) {
          setSelection({
            anchorRow: norm.minRow,
            anchorCol: norm.minCol,
            focusRow: norm.minRow + pasteRows - 1,
            focusCol: norm.minCol + maxPasteCols - 1,
          });
        }
        const msg =
          skippedReadOnly > 0
            ? `Pasted ${applied} cell(s) (${skippedReadOnly} read-only skipped)`
            : `Pasted ${pasteRows}x${maxPasteCols} (${applied} cell${applied === 1 ? "" : "s"})`;
        setStatusHint(msg);
      },
      [editable, norm, rows.length, columns.length, applyBatchCellEdits],
    );

    const copySelectionToClipboard = useCallback(
      async (clipboardData?: DataTransfer | null) => {
        if (!norm) return;
        const tsv = formatSelectionToTsv(rows, edits, norm);
        if (clipboardData) {
          clipboardData.setData("text/plain", tsv);
        }
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(tsv);
          }
        } catch {
          // clipboardData fallback already handled on copy event
        }
        const count = (norm.maxRow - norm.minRow + 1) * (norm.maxCol - norm.minCol + 1);
        setStatusHint(`Copied ${count} cell${count === 1 ? "" : "s"}`);
      },
      [norm, rows, edits],
    );

    const handleGridCopy = useCallback(
      (event: React.ClipboardEvent<HTMLDivElement>) => {
        const tag = (event.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        if (!norm) return;
        event.preventDefault();
        void copySelectionToClipboard(event.clipboardData);
      },
      [norm, copySelectionToClipboard],
    );

    const handleGridPaste = useCallback(
      (event: React.ClipboardEvent<HTMLDivElement>) => {
        const tag = (event.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        if (!editable || !norm) return;
        const text = event.clipboardData?.getData("text/plain");
        if (text === undefined || text === "") return;
        event.preventDefault();
        pasteMatrixAtSelection(text);
      },
      [editable, norm, pasteMatrixAtSelection],
    );

    const handleGridKeyDown = useCallback(
      (event: React.KeyboardEvent<HTMLDivElement>) => {
        const tag = (event.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        if (rows.length === 0 || columns.length === 0) return;

        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
          event.preventDefault();
          setSelection({
            anchorRow: 0,
            anchorCol: 0,
            focusRow: rows.length - 1,
            focusCol: columns.length - 1,
          });
          return;
        }

        if (event.key === "Escape") {
          setSelection(null);
          setStatusHint("");
          return;
        }

        if (!selection) return;

        const move = (dRow: number, dCol: number) => {
          event.preventDefault();
          const nextRow = Math.max(0, Math.min(rows.length - 1, selection.focusRow + dRow));
          const nextCol = Math.max(0, Math.min(columns.length - 1, selection.focusCol + dCol));
          if (event.shiftKey) {
            setSelection({
              ...selection,
              focusRow: nextRow,
              focusCol: nextCol,
            });
          } else {
            setSelection({
              anchorRow: nextRow,
              anchorCol: nextCol,
              focusRow: nextRow,
              focusCol: nextCol,
            });
          }
        };

        if (event.key === "ArrowUp") move(-1, 0);
        else if (event.key === "ArrowDown") move(1, 0);
        else if (event.key === "ArrowLeft") move(0, -1);
        else if (event.key === "ArrowRight") move(0, 1);
        else if (event.key === "Enter" || event.key === "F2") {
          if (!editable) return;
          const r = selection.anchorRow;
          const c = selection.anchorCol;
          if (readOnlyColumnIndices?.has(c)) {
            onNotify?.("info", `Column '${columns[c]?.name ?? ""}' is read-only.`);
            return;
          }
          event.preventDefault();
          const key = cellKey(r, c);
          const cell = rows[r]?.[c];
          const raw = edits.has(key)
            ? edits.get(key)!
            : cell?.kind === "null"
              ? "NULL"
              : cell?.text ?? "";
          setDraftValue(raw);
          setEditingCell({ rowIndex: r, cellIndex: c });
        }
      },
      [
        rows,
        columns,
        selection,
        editable,
        readOnlyColumnIndices,
        edits,
        onNotify,
      ],
    );

    const applyBulkFill = useCallback(
      (value: string) => {
        if (!editable || !norm) return;
        const updates: Array<{ rowIndex: number; cellIndex: number; value: string }> = [];
        for (let r = norm.minRow; r <= norm.maxRow; r++) {
          for (let c = norm.minCol; c <= norm.maxCol; c++) {
            updates.push({ rowIndex: r, cellIndex: c, value });
          }
        }
        const { applied, skippedReadOnly } = applyBatchCellEdits(updates);
        if (applied > 0) {
          const colLabel =
            norm.minCol === norm.maxCol
              ? ` in '${columns[norm.minCol]?.name}'`
              : "";
          setStatusHint(
            skippedReadOnly > 0
              ? `Updated ${applied} cell(s)${colLabel} (${skippedReadOnly} read-only skipped)`
              : `Updated ${applied} cell(s)${colLabel}`,
          );
        }
      },
      [editable, norm, columns, applyBatchCellEdits],
    );

    if (columns.length === 0) {
      return <div className="grid-empty">{emptyText}</div>;
    }

    const allSelected =
      selectable &&
      rows.length > 0 &&
      (selectedRows?.size ?? 0) === rows.length;

    const rowSpan = norm ? norm.maxRow - norm.minRow + 1 : 0;
    const colSpan = norm ? norm.maxCol - norm.minCol + 1 : 0;
    const isSingleColumnSelection = Boolean(norm && norm.minCol === norm.maxCol);
    const singleColEditable = Boolean(
      editable &&
        norm &&
        isSingleColumnSelection &&
        !readOnlyColumnIndices?.has(norm.minCol),
    );

    return (
      <div className="grid-shell">
        {norm ? (
          <div className="grid-bulk-bar">
            {singleColEditable ? (
              <>
                <span className="grid-bulk-label">
                  Col <strong>{columns[norm.minCol]?.name}</strong>
                  {keyColumnIndices?.has(norm.minCol) ? (
                    <span className="col-key-pill" style={{ marginLeft: 5 }}>
                      {keyKindLabel}
                    </span>
                  ) : null}{" "}
                  · {rowSpan} cell{rowSpan === 1 ? "" : "s"} (rows {norm.minRow + 1}
                  {rowSpan > 1 ? `-${norm.maxRow + 1}` : ""})
                </span>
                <input
                  className="input grid-bulk-input"
                  placeholder="Value for selected cells..."
                  value={bulkValue}
                  onChange={(e) => setBulkValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      applyBulkFill(bulkValue);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      clearSelection();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => applyBulkFill(bulkValue)}
                  title="Apply value to all selected cells in this column"
                >
                  Fill ({rowSpan})
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => applyBulkFill("NULL")}
                  title="Set all selected cells in this column to NULL"
                >
                  Set NULL
                </button>
              </>
            ) : (
              <span className="grid-bulk-label">
                Selected {rowSpan}x{colSpan} ({rowSpan * colSpan} cells)
                {!editable || (isSingleColumnSelection && readOnlyColumnIndices?.has(norm.minCol))
                  ? " (read-only)"
                  : ""}
              </span>
            )}
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => void copySelectionToClipboard()}
              title="Copy selected cells as Excel TSV (Cmd/Ctrl+C)"
            >
              Copy
            </button>
            {editable ? (
              <button
                type="button"
                className="btn sm ghost"
                onClick={async () => {
                  try {
                    const text = await navigator.clipboard.readText();
                    if (text) pasteMatrixAtSelection(text);
                  } catch {
                    onNotify?.("info", "Use Cmd/Ctrl+V inside the grid to paste from clipboard.");
                  }
                }}
                title="Paste Excel TSV starting at selection (Cmd/Ctrl+V)"
              >
                Paste
              </button>
            ) : null}
            {editable && !singleColEditable ? (
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => applyBulkFill("NULL")}
                title="Set editable cells in selection to NULL"
              >
                Set NULL
              </button>
            ) : null}
            <div className="spacer" style={{ flex: 1 }} />
            {statusHint ? (
              <span className="muted" style={{ fontSize: 11 }}>
                {statusHint}
              </span>
            ) : null}
            <button
              type="button"
              className="btn sm ghost"
              onClick={clearSelection}
              title="Cancel block selection (Esc)"
            >
              Cancel (Esc)
            </button>
            <button
              type="button"
              className="mini-icon"
              onClick={clearSelection}
              title="Close block bar (Esc)"
            >
              ×
            </button>
          </div>
        ) : null}

        <div
          className="grid-scroll"
          ref={scrollRef}
          tabIndex={0}
          onCopy={handleGridCopy}
          onPaste={handleGridPaste}
          onKeyDown={handleGridKeyDown}
          onWheel={(event) => {
            const el = scrollRef.current;
            if (!el) return;
            if (event.shiftKey && Math.abs(event.deltaY) > 0 && event.deltaX === 0) {
              el.scrollLeft += event.deltaY;
            }
          }}
        >
          <table className="grid">
            <thead>
              <tr>
                {selectable ? (
                  <th style={{ width: 28, textAlign: "center" }}>
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={() => onToggleAllRows?.()}
                      title="Select all rows on page"
                    />
                  </th>
                ) : null}
                <th className="rownum">#</th>
                {columns.map((column, index) => {
                  const lower = (column.type_name ?? "").toLowerCase();
                  const sym =
                    lower.includes("int") ||
                    lower.includes("num") ||
                    lower.includes("dec") ||
                    lower.includes("float") ||
                    lower.includes("double") ||
                    lower.includes("real")
                      ? "#"
                      : lower.includes("date") || lower.includes("time")
                        ? "T"
                        : lower.includes("json")
                          ? "{}"
                          : lower.includes("bool") || lower.includes("bit")
                            ? "01"
                            : lower
                              ? "Abc"
                              : "";
                  const isColSelected = Boolean(
                    norm && index >= norm.minCol && index <= norm.maxCol,
                  );
                  const isKeyCol = Boolean(keyColumnIndices?.has(index));
                  const isReadOnlyCol = Boolean(readOnlyColumnIndices?.has(index));
                  return (
                    <th
                      key={`${column.name}-${index}`}
                      className={isColSelected ? "th-col-selected" : undefined}
                      style={{ cursor: rows.length > 0 ? "pointer" : undefined }}
                      title={`${column.name}${column.type_name ? ` (${column.type_name})` : ""} — click to select column`}
                      onClick={(event) => {
                        if (rows.length === 0) return;
                        scrollRef.current?.focus();
                        if (event.shiftKey && selection) {
                          setSelection({
                            anchorRow: 0,
                            focusRow: rows.length - 1,
                            anchorCol: selection.anchorCol,
                            focusCol: index,
                          });
                        } else {
                          setSelection({
                            anchorRow: 0,
                            focusRow: rows.length - 1,
                            anchorCol: index,
                            focusCol: index,
                          });
                        }
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        <span>{column.name}</span>
                        {isKeyCol ? (
                          <span className="col-key-pill" title="Row identity key">
                            {keyKindLabel}
                          </span>
                        ) : null}
                        {editable && isReadOnlyCol ? (
                          <span className="col-ro-pill" title="Computed/aliased column is read-only">
                            RO
                          </span>
                        ) : null}
                      </div>
                      {column.type_name ? (
                        <div className="col-type-sub">
                          {sym ? <span className="col-type-sym">{sym}</span> : null}
                          <span>{column.type_name}</span>
                        </div>
                      ) : null}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={columns.length + (selectable ? 2 : 1)}>
                    <div className="grid-empty">{emptyText}</div>
                  </td>
                </tr>
              ) : (
                rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {selectable ? (
                      <td style={{ textAlign: "center" }}>
                        <input
                          type="checkbox"
                          checked={selectedRows?.has(rowIndex) ?? false}
                          onChange={() => onToggleRow?.(rowIndex)}
                          aria-label={`Select row ${rowIndex + 1}`}
                        />
                      </td>
                    ) : null}
                    <td
                      className="rownum"
                      style={{ cursor: "pointer" }}
                      title="Click to select entire row"
                      onClick={(event) => {
                        if (columns.length === 0) return;
                        scrollRef.current?.focus();
                        if (event.shiftKey && selection) {
                          setSelection({
                            anchorRow: selection.anchorRow,
                            focusRow: rowIndex,
                            anchorCol: 0,
                            focusCol: columns.length - 1,
                          });
                        } else {
                          setSelection({
                            anchorRow: rowIndex,
                            focusRow: rowIndex,
                            anchorCol: 0,
                            focusCol: columns.length - 1,
                          });
                        }
                      }}
                    >
                      {rowNumberOffset + rowIndex + 1}
                    </td>
                    {columns.map((_, cellIndex) => {
                      const cell = row[cellIndex] ?? {
                        kind: "null",
                        text: "",
                        truncated: false,
                      };
                      const key = cellKey(rowIndex, cellIndex);
                      const isEdited = edits.has(key);
                      const isReadOnlyCol = Boolean(readOnlyColumnIndices?.has(cellIndex));
                      const canEditCell = editable && !isReadOnlyCol;
                      const isEditing =
                        canEditCell &&
                        editingCell?.rowIndex === rowIndex &&
                        editingCell?.cellIndex === cellIndex;
                      const displayValue = getCellValue(rowIndex, cellIndex);

                      const isSelected = Boolean(
                        norm &&
                          rowIndex >= norm.minRow &&
                          rowIndex <= norm.maxRow &&
                          cellIndex >= norm.minCol &&
                          cellIndex <= norm.maxCol,
                      );
                      const isAnchor = Boolean(
                        selection &&
                          selection.anchorRow === rowIndex &&
                          selection.anchorCol === cellIndex,
                      );

                      if (!isEditing) {
                        return (
                          <td
                            key={cellIndex}
                            data-cell={`${rowIndex}-${cellIndex}`}
                            className={`${cellClass(cell)}${
                              cell.truncated ? " cell-truncated" : ""
                            }${isEdited ? " cell-edited" : ""}${
                              isSelected ? " cell-selected" : ""
                            }${isAnchor ? " cell-anchor" : ""}${
                              editable && isReadOnlyCol ? " cell-readonly" : ""
                            }`}
                            title={
                              canEditCell
                                ? `${cell.kind === "null" ? "NULL" : cellLabel(cell)} (double-click to edit)`
                                : cell.kind === "null"
                                  ? "NULL"
                                  : cellLabel(cell)
                            }
                            onMouseDown={(event) => {
                              if (event.button !== 0) return;
                              scrollRef.current?.focus();
                              if (event.shiftKey && selection) {
                                setSelection({
                                  ...selection,
                                  focusRow: rowIndex,
                                  focusCol: cellIndex,
                                });
                              } else {
                                isDraggingRef.current = true;
                                setSelection({
                                  anchorRow: rowIndex,
                                  anchorCol: cellIndex,
                                  focusRow: rowIndex,
                                  focusCol: cellIndex,
                                });
                              }
                            }}
                            onMouseEnter={() => {
                              if (!isDraggingRef.current) return;
                              setSelection((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      focusRow: rowIndex,
                                      focusCol: cellIndex,
                                    }
                                  : prev,
                              );
                            }}
                            onDoubleClick={
                              canEditCell
                                ? () => {
                                    const raw = edits.has(key)
                                      ? edits.get(key)!
                                      : cell.kind === "null"
                                        ? "NULL"
                                        : cell.text;
                                    setDraftValue(raw);
                                    setEditingCell({ rowIndex, cellIndex });
                                  }
                                : undefined
                            }
                          >
                            {displayValue}
                          </td>
                        );
                      }

                      return (
                        <td key={cellIndex} className="cell-editing">
                          <input
                            className="cell-input"
                            value={draftValue}
                            onChange={(event) => setDraftValue(event.target.value)}
                            onBlur={() =>
                              commitEdit(rowIndex, cellIndex, draftValue)
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                commitEdit(rowIndex, cellIndex, draftValue);
                              } else if (event.key === "Escape") {
                                setEditingCell(null);
                              }
                            }}
                            autoFocus
                          />
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {editable && !hideEditActions && edits.size > 0 ? (
          <div className="grid-edit-actions">
            <button
              className="btn sm ghost"
              onClick={discardPendingChanges}
              title="Discard unsaved cell edits"
            >
              Discard
            </button>
            <button
              className="btn sm primary"
              onClick={() =>
                onRequestApply ? onRequestApply() : applyPendingChanges()
              }
              title="Apply cell edits to database"
            >
              Apply
            </button>
            <span className="muted">
              {edits.size} pending change{edits.size !== 1 ? "s" : ""}
            </span>
          </div>
        ) : null}
      </div>
    );
  },
);

DataGrid.displayName = "DataGrid";

export interface GridFooterBarProps {
  canAdd: boolean;
  canDelete: boolean;
  canApply: boolean;
  canDiscard: boolean;
  canRefresh: boolean;
  canStop: boolean;
  pendingCount?: number;
  deleteCount?: number;
  sqlPreview?: string;
  metaText?: string;
  onAdd: () => void;
  onDelete: () => void;
  onApply: () => void;
  onDiscard: () => void;
  onRefresh: () => void;
  onStop: () => void;
  rightSlot?: ReactNode;
}

export function GridFooterBar({
  canAdd,
  canDelete,
  canApply,
  canDiscard,
  canRefresh,
  canStop,
  pendingCount = 0,
  deleteCount = 0,
  sqlPreview,
  metaText,
  onAdd,
  onDelete,
  onApply,
  onDiscard,
  onRefresh,
  onStop,
  rightSlot,
}: GridFooterBarProps) {
  return (
    <div className="grid-footer">
      <div className="grid-footer-bar">
        <div className="grid-footer-actions" role="toolbar" aria-label="Grid record actions">
          <button
            type="button"
            className="grid-footer-btn"
            disabled={!canAdd}
            onClick={onAdd}
            title="Add Record"
            aria-label="Add Record"
          >
            <IconPlus size={14} />
          </button>
          <button
            type="button"
            className="grid-footer-btn"
            disabled={!canDelete}
            onClick={onDelete}
            title={deleteCount > 0 ? `Delete Records (${deleteCount})` : "Delete Records"}
            aria-label="Delete Records"
          >
            <IconMinus size={14} />
          </button>
          <span className="grid-footer-sep" aria-hidden="true" />
          <button
            type="button"
            className={`grid-footer-btn${canApply ? " apply-active" : ""}`}
            disabled={!canApply}
            onClick={onApply}
            title={pendingCount > 0 ? `Apply Changes (${pendingCount})` : "Apply Changes"}
            aria-label="Apply Changes"
          >
            <IconCheck size={14} />
          </button>
          <button
            type="button"
            className={`grid-footer-btn${canDiscard ? " discard-active" : ""}`}
            disabled={!canDiscard}
            onClick={onDiscard}
            title="Discard Changes"
            aria-label="Discard Changes"
          >
            <IconX size={14} />
          </button>
          <span className="grid-footer-sep" aria-hidden="true" />
          <button
            type="button"
            className="grid-footer-btn"
            disabled={!canRefresh}
            onClick={onRefresh}
            title="Refresh"
            aria-label="Refresh"
          >
            <IconRefresh size={13} />
          </button>
          <button
            type="button"
            className={`grid-footer-btn${canStop ? " stop-active" : ""}`}
            disabled={!canStop}
            onClick={onStop}
            title="Stop"
            aria-label="Stop"
          >
            <IconStop size={12} />
          </button>
        </div>

        {sqlPreview ? (
          <span className="mono truncate grid-footer-sql" title={sqlPreview}>
            {sqlPreview}
          </span>
        ) : (
          <div style={{ flex: 1 }} />
        )}

        {rightSlot ? <div className="grid-footer-right">{rightSlot}</div> : null}
      </div>
      {metaText ? <div className="grid-footer-meta">{metaText}</div> : null}
    </div>
  );
}

export const PAGE_LIMIT_PRESETS = [25, 50, 100, 200, 500, 1000, 2000, 5000] as const;

const PAGE_LIMIT_STORAGE_KEY = "navicow.gridPageLimit";

export function loadSavedPageLimit(fallback = 200): number {
  try {
    const raw = window.localStorage.getItem(PAGE_LIMIT_STORAGE_KEY);
    if (!raw) return fallback;
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(50000, n);
  } catch {
    return fallback;
  }
}

export function savePageLimit(limit: number): void {
  const clamped = Math.max(1, Math.min(50000, Math.floor(limit)));
  try {
    window.localStorage.setItem(PAGE_LIMIT_STORAGE_KEY, String(clamped));
  } catch {
    // ignore storage errors
  }
}

export interface GridPagerControlsProps {
  page: number;
  totalPages: number;
  limit: number;
  disabled?: boolean;
  hasNext: boolean;
  canGoLast: boolean;
  onPageChange: (nextPage: number) => void;
  onLimitChange: (nextLimit: number) => void;
}

export function GridPagerControls({
  page,
  totalPages,
  limit,
  disabled = false,
  hasNext,
  canGoLast,
  onPageChange,
  onLimitChange,
}: GridPagerControlsProps) {
  const [pageInput, setPageInput] = useState(String(page));
  const [customOpen, setCustomOpen] = useState(false);
  const [customInput, setCustomInput] = useState(String(limit));

  useEffect(() => {
    setPageInput(String(page));
  }, [page]);

  const jumpToPage = () => {
    const parsed = Math.floor(Number(pageInput));
    const target = Number.isFinite(parsed)
      ? Math.max(1, Math.min(totalPages, parsed))
      : page;
    setPageInput(String(target));
    if (target !== page) onPageChange(target);
  };

  const applyCustomLimit = () => {
    const parsed = Math.floor(Number(customInput));
    if (Number.isFinite(parsed) && parsed >= 1) {
      const clamped = Math.min(50000, parsed);
      if (clamped !== limit) onLimitChange(clamped);
    }
    setCustomOpen(false);
  };

  const hasPreset = (PAGE_LIMIT_PRESETS as readonly number[]).includes(limit);

  return (
    <div className="grid-pager-controls">
      {customOpen ? (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <input
            type="number"
            min={1}
            max={50000}
            className="input grid-limit-input"
            value={customInput}
            onChange={(e) => setCustomInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") applyCustomLimit();
              if (e.key === "Escape") setCustomOpen(false);
            }}
            title="Custom records per page (1 - 50000)"
            aria-label="Custom records per page"
            autoFocus
          />
          <button
            type="button"
            className="btn sm primary"
            onClick={applyCustomLimit}
            title="Apply records per page limit"
          >
            OK
          </button>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => setCustomOpen(false)}
            title="Cancel"
          >
            ×
          </button>
        </span>
      ) : (
        <select
          className="select grid-pager-select"
          value={String(limit)}
          disabled={disabled}
          onChange={(event) => {
            if (event.target.value === "__custom__") {
              setCustomInput(String(limit));
              setCustomOpen(true);
              return;
            }
            const next = Number(event.target.value);
            if (Number.isFinite(next) && next >= 1) {
              onLimitChange(next);
            }
          }}
          title="Records per page"
          aria-label="Records per page"
        >
          {!hasPreset ? (
            <option value={String(limit)}>{limit} / page</option>
          ) : null}
          {PAGE_LIMIT_PRESETS.map((value) => (
            <option key={value} value={String(value)}>
              {value} / page
            </option>
          ))}
          <option value="__custom__">Custom…</option>
        </select>
      )}
      <button
        type="button"
        className="btn sm"
        disabled={page <= 1 || disabled}
        onClick={() => onPageChange(1)}
        title="First page"
      >
        |&lt;
      </button>
      <button
        type="button"
        className="btn sm"
        disabled={page <= 1 || disabled}
        onClick={() => onPageChange(Math.max(1, page - 1))}
        title="Previous page"
      >
        &lt;
      </button>
      <input
        className="input grid-page-input"
        value={pageInput}
        disabled={disabled}
        onChange={(e) => setPageInput(e.target.value)}
        onBlur={jumpToPage}
        onKeyDown={(e) => {
          if (e.key === "Enter") jumpToPage();
        }}
        title={`Page ${page} of ${totalPages} (press Enter)`}
        aria-label="Page number"
      />
      <span className="muted">/ {totalPages}</span>
      <button
        type="button"
        className="btn sm"
        disabled={!hasNext || disabled}
        onClick={() => onPageChange(page + 1)}
        title="Next page"
      >
        &gt;
      </button>
      <button
        type="button"
        className="btn sm"
        disabled={!canGoLast || disabled}
        onClick={() => onPageChange(totalPages)}
        title="Last page"
      >
        &gt;|
      </button>
    </div>
  );
}

export { DataGrid };
export type { DataGridRef };
