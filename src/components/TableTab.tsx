import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { sql as sqlLang } from "@codemirror/lang-sql";
import { ask } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, QueryResult } from "../types";
import { errorText, queryOne } from "../api";
import * as D from "../dialect";
import { DataGrid, DEFAULT_MARK } from "./DataGrid";
import { CellEditor } from "./CellEditor";
import { DialogHead } from "./DialogHead";
import { useCommands } from "../commands";
import { PAGE_SIZES, getSettings, useSettings } from "../settings";
import { dateKindOf } from "./DatePicker";
import { useDarkMode } from "../theme";
import { activeCount, buildOrder, buildWhere, emptyFilterSort, FilterSortPanel, newRule, type FilterSortState } from "./FilterSortPanel";

interface Props {
  conn: ConnectionConfig;
  database: string;
  schema: string | null;
  table: string;
  objectType: "table" | "view";
  onOpenQuery: (sql: string) => void;
  onDesign: () => void;
  /** Whether the tab holds unsaved row edits. */
  onDirty?: (dirty: boolean) => void;
  /** The visible tab: only it answers the menu bar. */
  active?: boolean;
}

interface ColumnInfo {
  name: string;
  type: string;
  nullable: string;
  default: string | null;
  key: string;
  /** Filled in by the database (AUTO_INCREMENT, identity, serial, SQLite's INTEGER PRIMARY KEY). */
  auto: boolean;
}

/** Tab-separated clipboard text (as Copy rows gives) to rows of cells. */
function parseTsv(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => l.split("\t"));
}

export function TableTab({ conn, database, schema, table, objectType, onOpenQuery, onDesign, onDirty, active = true }: Props) {
  const d = conn.driver;
  const qualified = D.qualifiedName(d, database, schema, table);
  const sdb = D.sessionDb(d, database);
  const dark = useDarkMode();

  const [view, setView] = useState<"data" | "structure" | "ddl">("data");
  const [structure, setStructure] = useState<QueryResult | null>(null);
  const [data, setData] = useState<QueryResult | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(() => getSettings().pageSize);
  const settings = useSettings();
  const [fs, setFs] = useState<FilterSortState>(emptyFilterSort);
  const [showFs, setShowFs] = useState(false);
  const where = buildWhere(d, fs);
  const orderBy = buildOrder(d, fs);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");
  const [ddl, setDdl] = useState<string>("");
  const [selectedRows, setSelectedRows] = useState<number[]>([]);
  /** Bumped on every load so the grid clears its selection. */
  const [loadSeq, setLoadSeq] = useState(0);
  const [inserting, setInserting] = useState(false);
  const [activeCell, setActiveCell] = useState<{ r: number; c: number } | null>(null);
  // Navicat-style row buffer: edits in one row stay pending until the row is left or saved.
  const [pend, setPend] = useState<{ r: number; values: Record<number, string | null> } | null>(null);
  const [focusCell, setFocusCell] = useState<{ r: number; c: number; n: number } | null>(null);
  const [editorFocus, setEditorFocus] = useState(0);
  /**
   * Unsaved rows below the data (↓ on the last row, or pasted), each the values typed into it.
   * They're inserted together when you leave them for a stored row, or save.
   */
  const [newRows, setNewRows] = useState<Record<number, string | null>[]>([]);
  const newRow = newRows.length > 0;
  const [cellEditorOpen, setCellEditorOpen] = useState(() => localStorage.getItem("everysql.cellEditorOpen") === "1");
  const toggleCellEditor = () =>
    setCellEditorOpen((v) => {
      localStorage.setItem("everysql.cellEditorOpen", v ? "0" : "1");
      return !v;
    });

  const columns: ColumnInfo[] = useMemo(() => {
    if (!structure) return [];
    const idx = (n: string) => structure.columns.indexOf(n);
    const [iN, iT, iNu, iD, iK, iE] = ["Name", "Type", "Nullable", "Default", "Key", "Extra"].map(idx);
    const pkCount = structure.rows.filter((r) => iK >= 0 && r[iK] === "PRI").length;
    return structure.rows.map((r) => {
      const type = r[iT] ?? "";
      const key = (iK >= 0 ? r[iK] : "") ?? "";
      const extra = (iE >= 0 ? r[iE] : "") ?? "";
      return {
        name: r[iN] ?? "",
        type,
        nullable: r[iNu] ?? "",
        default: iD >= 0 ? r[iD] : null,
        key,
        auto:
          /auto_increment|identity|serial/i.test(extra) ||
          (d === "sqlite" && key === "PRI" && pkCount === 1 && type.toUpperCase() === "INTEGER"),
      };
    });
  }, [structure]);

  const pkColumns = columns.filter((c) => c.key === "PRI").map((c) => c.name);
  const editable = objectType === "table" && pkColumns.length > 0;

  const loadStructure = useCallback(async () => {
    try {
      setStructure(await queryOne(conn.id, sdb, D.columnsSql(d, database, schema, table)));
    } catch (e) {
      setError(errorText(e));
    }
  }, [conn.id, sdb, d, database, schema, table]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const sql = D.selectPageSql(d, qualified, { limit: pageSize, offset: page * pageSize, where, orderBy });
      const r = await queryOne(conn.id, sdb, sql, pageSize);
      setData(r);
      setLoadSeq((n) => n + 1);
      setStatus(`${r.elapsedMs} ms`);
      queryOne(conn.id, sdb, D.countSql(qualified, where))
        .then((c) => setTotal(Number(c.rows[0]?.[0] ?? 0)))
        .catch(() => setTotal(null));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [conn.id, sdb, d, qualified, page, pageSize, where, orderBy]);

  useEffect(() => {
    loadStructure();
  }, [loadStructure]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (view !== "ddl" || ddl) return;
    const q = D.ddlSql(d, database, schema, table, objectType);
    if (!q) {
      setDdl(columns.length ? D.generateCreateTable(d, qualified, columns.map((c) => [c.name, c.type, c.nullable, c.default, c.key])) + "\n\n-- Generated from column metadata (indexes and constraints other than the primary key are not shown)." : "");
      return;
    }
    queryOne(conn.id, sdb, q)
      .then((r) => {
        const row = r.rows[r.rows.length - 1] ?? [];
        // SHOW CREATE returns (name, ddl, ...); others return the DDL in the first column.
        setDdl((d === "mysql" || d === "mariadb" ? row[1] : row[0]) ?? "");
      })
      .catch((e) => setDdl("-- " + errorText(e)));
  }, [view, ddl, columns]); // eslint-disable-line react-hooks/exhaustive-deps

  const keyOf = (row: (string | null)[]) => {
    if (!data) return [];
    return pkColumns.map((name) => ({ column: name, value: row[data.columns.indexOf(name)] ?? null }));
  };

  const runChange = async (sql: string): Promise<boolean> => {
    try {
      const r = await queryOne(conn.id, sdb, sql);
      if (r.rowsAffected === 0) {
        setStatus("No rows changed — the row may have been modified by someone else.");
        return false;
      }
      setStatus(`OK: ${sql}`);
      return true;
    } catch (e) {
      setStatus("");
      setError(errorText(e) + "\n\n" + sql);
      return false;
    }
  };

  const dataRef = useRef(data);
  dataRef.current = data;
  const pendRef = useRef(pend);
  pendRef.current = pend;
  const newRowsRef = useRef(newRows);
  newRowsRef.current = newRows;
  const activeRef = useRef(activeCell);
  activeRef.current = activeCell;
  /** Index of the first new row, or null. */
  const newIndex = data && newRow ? data.rows.length : null;
  const isNewRow = (r: number) => newRowsRef.current.length > 0 && r >= (dataRef.current?.rows.length ?? Infinity);
  const posting = useRef<Promise<boolean> | null>(null);
  const setNew = (list: Record<number, string | null>[]) => {
    newRowsRef.current = list;
    setNewRows(list);
  };

  /** Only the values that really differ from what's stored (stored rows only). */
  const changesOf = (p: typeof pend) => {
    const row = p && dataRef.current?.rows[p.r];
    return row ? Object.entries(p.values).filter(([c, v]) => v !== row[+c]).map(([c, v]) => [+c, v] as const) : [];
  };
  const rowDirty = changesOf(pend).length > 0 || newRows.some((v) => Object.keys(v).length > 0);

  useEffect(() => {
    onDirty?.(rowDirty);
  }, [rowDirty]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Sets values in a new row; DEFAULT_MARK takes the column back to "(Default)". */
  const editNew = (r: number, values: Record<number, string | null>) => {
    const i = r - (dataRef.current?.rows.length ?? 0);
    const list = newRowsRef.current.slice();
    const row = { ...list[i] };
    for (const [c, v] of Object.entries(values)) {
      if (v === DEFAULT_MARK) delete row[+c];
      else row[+c] = v;
    }
    list[i] = row;
    setNew(list);
  };

  /** Puts edits of one row in the row buffer (any other row's edits are saved first). */
  const editRow = async (r: number, values: Record<number, string | null>) => {
    if (!dataRef.current) return false;
    if (isNewRow(r)) {
      editNew(r, values);
      return true;
    }
    const p = pendRef.current;
    if (((p && p.r !== r) || newRowsRef.current.length) && !(await postPending())) return false;
    setPend((cur) => ({ r, values: { ...(cur && cur.r === r ? cur.values : {}), ...values } }));
    return true;
  };
  const editCell = (r: number, c: number, value: string | null) => editRow(r, { [c]: value });

  /** Inserts the new rows that have values, one INSERT each; untouched ones just disappear. */
  const postNewRows = async (): Promise<boolean> => {
    const cur = dataRef.current!;
    const todo = newRowsRef.current.filter((v) => Object.keys(v).length > 0);
    let done = 0;
    for (const values of todo) {
      const sql = D.insertSql(d, qualified, Object.entries(values).map(([c, v]) => ({ column: cur.columns[+c], value: v })));
      if (!(await runChange(sql))) {
        // Keep the failed row and the ones after it, so they can be fixed and saved again.
        setNew(todo.slice(done));
        if (done) setTotal((t) => (t === null ? t : t + done));
        if (done) setStatus(`${done} of ${todo.length} rows inserted; the next one failed`);
        return false;
      }
      done++;
    }
    setNew([]);
    if (!done) return true;
    setError(null);
    setTotal((t) => (t === null ? t : t + done));
    // Reload to show generated ids and defaults, then go back to where the user moved.
    const at = activeRef.current;
    await loadData();
    if (at) setFocusCell({ r: Math.min(at.r, (dataRef.current?.rows.length ?? 1) - 1), c: at.c, n: Date.now() });
    setStatus(done === 1 ? "Row inserted" : `${done} rows inserted`);
    return true;
  };

  /** Saves the edited row as one UPDATE, and any new rows. Resolves false (keeping the edits) if it fails. */
  const postPending = (): Promise<boolean> => {
    if (posting.current) return posting.current;
    const p = pendRef.current;
    const cur = dataRef.current;
    const changes = changesOf(p);
    if (!cur) return Promise.resolve(true);
    if (!p || !changes.length) {
      if (p) setPend(null);
      if (!newRowsRef.current.length) return Promise.resolve(true);
      posting.current = postNewRows().finally(() => (posting.current = null));
      return posting.current;
    }
    const row = cur.rows[p.r];
    const sets = changes
      .map(([c, v]) => `${D.quoteIdent(d, cur.columns[c])} = ${v === DEFAULT_MARK ? "DEFAULT" : D.quoteLiteral(d, v)}`)
      .join(", ");
    const sql = `UPDATE ${qualified} SET ${sets} WHERE ${D.whereKey(d, keyOf(row))}`;
    posting.current = runChange(sql).then(async (ok) => {
      posting.current = null;
      if (!ok) return false;
      setError(null);
      setPend((x) => (x === p ? null : x));
      if (changes.some(([, v]) => v === DEFAULT_MARK)) {
        // Only the database knows what DEFAULT became.
        const at = activeRef.current;
        await loadData();
        if (at) setFocusCell({ r: at.r, c: at.c, n: Date.now() });
      } else {
        const latest = dataRef.current!;
        const rows = latest.rows.slice();
        rows[p.r] = rows[p.r].map((v, i) => (i in p.values ? p.values[i] : v));
        setData({ ...latest, rows });
      }
      return postPending();
    });
    return posting.current;
  };

  const cancelPending = () => {
    const p = pendRef.current;
    setPend(null);
    if (newRowsRef.current.length) {
      const typed = newRowsRef.current.some((v) => Object.keys(v).length > 0);
      setNew([]);
      const last = (dataRef.current?.rows.length ?? 1) - 1;
      if (last >= 0) setFocusCell({ r: last, c: activeRef.current?.c ?? 0, n: Date.now() });
      if (typed) setStatus("New rows discarded");
    } else if (p) setStatus("Edits discarded");
  };

  /**
   * ↓ or Enter on the last row (and Add row): save the row being left (an edited
   * stored row or the new rows), like Navicat, then add an empty row below and go to it.
   */
  const appendRow = async (c: number) => {
    if (!dataRef.current) return;
    const list = newRowsRef.current;
    // ↓ on an untouched new row stays there instead of piling up empty rows.
    if (list.length && !Object.keys(list[list.length - 1]).length) return;
    if (!(await postPending())) return;
    const cur = dataRef.current;
    if (!cur) return;
    const rest = newRowsRef.current;
    setNew([...rest, {}]);
    setFocusCell({ r: cur.rows.length + rest.length, c, n: performance.now() });
  };

  // An empty table shows one untouched new row ("(N/A)"), ready to type into, like Navicat.
  useEffect(() => {
    if (editable && data && data.rows.length === 0 && newRows.length === 0) setNew([{}]);
  }, [editable, data, newRows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Ctrl+V: tab-separated rows (as Copy rows gives). On a new row they fill it and add more
   * new rows below; on a stored row, one row of values goes into that row's edits.
   * Auto-increment columns of whole copied rows are skipped; empty cells in new rows stay "(Default)".
   */
  const pasteRows = async (r: number, c: number, text: string) => {
    const cur = dataRef.current;
    if (!cur) return;
    const lines = parseTsv(text);
    const ncol = cur.columns.length;
    const whole = lines.every((l) => l.length === ncol);
    const start = whole ? 0 : c;
    const toValues = (cells: string[], forNew: boolean) => {
      const values: Record<number, string | null> = {};
      cells.forEach((v, i) => {
        const col = start + i;
        if (col >= ncol) return;
        // A copied row's generated id would clash with the row it came from.
        if (whole && columns.find((x) => x.name === cur.columns[col])?.auto) return;
        if (forNew && v === "") return;
        values[col] = v;
      });
      return values;
    };
    if (!isNewRow(r)) {
      if (lines.length > 1) {
        setStatus("To paste several rows, go below the last row (↓) and paste there.");
        return;
      }
      await editRow(r, toValues(lines[0], false));
      return;
    }
    const i = r - cur.rows.length;
    const list = newRowsRef.current.slice();
    lines.forEach((cells, k) => {
      const at = i + k;
      const vals = toValues(cells, true);
      list[at] = { ...(at < list.length ? list[at] : {}), ...vals };
    });
    setNew(list);
    setFocusCell({ r: cur.rows.length + i + lines.length - 1, c, n: Date.now() });
    setStatus(lines.length === 1 ? "Pasted 1 row (not saved yet)" : `Pasted ${lines.length} rows (not saved yet)`);
  };

  /** Runs `fn` once the pending row is saved (refresh, paging, filtering...). */
  const afterPost = (fn: () => void) => async () => {
    if (await postPending()) fn();
  };

  // Leaving the edited row saves it; if that fails, go back to the row.
  useEffect(() => {
    const p = pendRef.current;
    if (!activeCell) return;
    const n = dataRef.current?.rows.length ?? 0;
    const list = newRowsRef.current;
    if (list.length) {
      if (activeCell.r < n) {
        // Left the new rows for a stored row: insert them.
        postPending().then((ok) => {
          if (!ok) setFocusCell({ r: n, c: activeCell.c, n: Date.now() });
        });
      } else {
        // Moving up through the new rows drops untouched ones left behind at the bottom.
        let end = list.length;
        while (end > activeCell.r - n + 1 && !Object.keys(list[end - 1]).length) end--;
        if (end < list.length) setNew(list.slice(0, end));
      }
      return;
    }
    if (!p || activeCell.r === p.r) return;
    postPending().then((ok) => {
      if (!ok) setFocusCell({ r: p.r, c: activeCell.c, n: Date.now() });
    });
  }, [activeCell?.r]); // eslint-disable-line react-hooks/exhaustive-deps

  const deleteRows = async (list: number[]) => {
    if (!data || !list.length) return;
    if (newRow && list.some((r) => r >= data.rows.length)) {
      const n = data.rows.length;
      setNew(newRows.filter((_, i) => !list.includes(n + i)));
      list = list.filter((r) => r < n);
      if (!list.length) return;
    }
    if (pend && list.includes(pend.r)) setPend(null);
    else if (!(await postPending())) return;
    const keys = list.map((r) => keyOf(data.rows[r]));
    const one = D.deleteSql(d, qualified, keys[0]);
    const msg =
      list.length === 1
        ? `Delete this row?\n\n${one}`
        : `Delete ${list.length} rows from ${table}?\n\nThis cannot be undone.`;
    if (!(await ask(msg, { title: list.length === 1 ? "Delete row" : "Delete rows", kind: "warning" }))) return;

    // One DELETE per 100 rows: WHERE (pk = a) OR (pk = b) ...
    let deleted = 0;
    try {
      for (let i = 0; i < keys.length; i += 100) {
        const where = keys.slice(i, i + 100).map((k) => `(${D.whereKey(d, k)})`).join(" OR ");
        const r = await queryOne(conn.id, sdb, `DELETE FROM ${qualified} WHERE ${where}`);
        deleted += r.rowsAffected ?? 0;
      }
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
    if (deleted) {
      const gone = new Set(list);
      setData({ ...data, rows: data.rows.filter((_, i) => !gone.has(i)) });
      setTotal((t) => (t === null ? t : Math.max(0, t - deleted)));
      setLoadSeq((n) => n + 1);
    }
    setStatus(
      deleted === list.length
        ? `Deleted ${deleted} row${deleted === 1 ? "" : "s"}`
        : `Deleted ${deleted} of ${list.length} rows — refresh to see the current data`,
    );
  };

  const applyFs = (next: FilterSortState) =>
    afterPost(() => {
      setPage(0);
      setFs(next);
    })();

  // Header click cycles that column: ascending, descending, unsorted.
  const toggleSort = (column: string) => {
    const cur = fs.mode === "builder" && fs.sorts.length === 1 && fs.sorts[0].column === column ? fs.sorts[0] : null;
    const sorts = !cur ? [{ column, desc: false }] : !cur.desc ? [{ column, desc: true }] : [];
    applyFs({ ...fs, mode: "builder", sorts });
  };

  const headerSort = fs.mode === "builder" && fs.sorts.length ? fs.sorts[0] : null;

  const filterBy = (r: number, c: number, op: "=" | "<>") => {
    if (!data) return;
    const v = data.rows[r][c];
    const column = data.columns[c];
    const rule = v === null ? newRule(column, op === "=" ? "null" : "not null") : newRule(column, op, v);
    applyFs({ ...fs, mode: "builder", rules: [...(fs.mode === "builder" ? fs.rules : []), rule] });
  };

  const gridWrapRef = useRef<HTMLDivElement>(null);
  /** Sends a key to the grid, as if typed there (used by menu commands the grid handles itself). */
  const gridKey = (key: string) => {
    const g = gridWrapRef.current?.querySelector<HTMLElement>(".grid");
    if (!g) return;
    g.focus();
    g.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  };
  const typeAt = (c: number) => columns.find((x) => x.name === data?.columns[c])?.type;

  useCommands(active, () => {
    const inData = view === "data" && !!data;
    const cell = inData && editable && activeCell && activeCell.c < (data?.columns.length ?? 0) ? activeCell : null;
    const setCell = (v: string | null) => cell && editCell(cell.r, cell.c, v);
    const kind = cell ? dateKindOf(typeAt(cell.c), d === "oracle") : null;
    return {
      refresh: afterPost(view === "data" ? loadData : () => setView(view)),
      ...(inData
        ? {
            filterSort: () => setShowFs((v) => !v),
            cellEditor: toggleCellEditor,
            ...(objectType === "table" && columns.length
              ? { addRow: () => (editable ? appendRow(activeCell?.c ?? 0) : setInserting(true)) }
              : {}),
            ...(editable && selectedRows.length ? { deleteRows: () => deleteRows(selectedRows) } : {}),
            ...(rowDirty || newRow ? { save: () => postPending(), postRow: () => postPending(), discardRow: cancelPending } : {}),
          }
        : {}),
      ...(cell
        ? {
            setNull: () => setCell(null),
            setEmpty: () => setCell(""),
            ...(d !== "sqlite" || isNewRow(cell.r) ? { setDefault: () => setCell(DEFAULT_MARK) } : {}),
            ...(uuidFit(typeAt(cell.c)) === "ok" ? { generateUuid: () => setCell(randomUuid()) } : {}),
            ...(kind ? { pickDate: () => gridKey("F4") } : {}),
          }
        : {}),
      ...(objectType === "table" ? { designTable: onDesign } : {}),
    };
  });

  const pages = total === null ? null : Math.max(1, Math.ceil(total / pageSize));
  const from = page * pageSize;

  return (
    <div className="table-tab">
      <div className="subtabs">
        {(["data", "structure", "ddl"] as const).map((v) => (
          <button key={v} className={"subtab" + (view === v ? " active" : "")} onClick={() => setView(v)}>
            {v === "data" ? "Data" : v === "structure" ? "Structure" : "DDL"}
          </button>
        ))}
        <div className="spacer" />
        <span className="muted small">{qualified}</span>
        {objectType === "table" && (
          <button className="btn small design-btn" onClick={onDesign} title="Change fields, types, keys and indexes">
            ✎ Design table
          </button>
        )}
      </div>

      {view === "data" && (
        <>
          <div className="toolbar">
            <button className="btn" onClick={afterPost(loadData)} title="Refresh">⟳ Refresh</button>
            {objectType === "table" && (
              <>
                <button className="btn" onClick={() => (editable && data ? appendRow(activeCell?.c ?? 0) : setInserting(true))} disabled={!columns.length} title={editable ? "Add a row at the bottom (or press ↓ on the last row)" : "Add a row"}>＋ Add row</button>
                <button
                  className="btn"
                  onClick={() => deleteRows(selectedRows)}
                  disabled={!editable || selectedRows.length === 0}
                  title="Delete the selected rows (Shift+Del)"
                >
                  − Delete {selectedRows.length > 1 ? `${selectedRows.length} rows` : "row"}
                </button>
              </>
            )}
            <div className="sep" />
            <button className={"btn" + (showFs ? " toggled" : "")} onClick={() => setShowFs((v) => !v)} title="Filter and sort">
              ⧩ Filter & Sort{activeCount(fs) > 0 && <span className="pill">{activeCount(fs)}</span>}
            </button>
            {where && !showFs && <span className="muted small ellipsis" title={where}>WHERE {where}</span>}
            <div className="spacer" />
            <button className={"btn" + (cellEditorOpen ? " toggled" : "")} onClick={toggleCellEditor} title="Show or hide the multi-line cell editor">
              ✎ Cell editor
            </button>
            <button className="btn" onClick={() => onOpenQuery(D.selectPageSql(d, qualified, { limit: pageSize, offset: from, where, orderBy }))} title="Open this query in a new query tab">
              SQL
            </button>
          </div>
          {showFs && (
            <FilterSortPanel driver={d} columns={data?.columns.length ? data.columns : columns.map((c) => c.name)} value={fs} onApply={applyFs} />
          )}
          {error && <pre className="error-banner" onClick={() => setError(null)} title="Click to dismiss">{error}</pre>}
          <div className="grid-wrap" ref={gridWrapRef}>
            {loading && !data ? (
              <div className="results-placeholder"><span className="spinner" /> Loading…</div>
            ) : data ? (
              <DataGrid
                columns={data.columns}
                rows={newRow ? [...data.rows, ...newRows.map((v) => data.columns.map((_, c) => (c in v ? v[c] : null)))] : data.rows}
                rowNumberOffset={from}
                onCommitEdit={editable ? editCell : undefined}
                newRows={newRows}
                canSetDefault={(r) => d !== "sqlite" || r >= data.rows.length}
                onPaste={editable ? pasteRows : undefined}
                columnTypes={!settings.showColumnTypes ? undefined : data.columns.map((name) => columns.find((x) => x.name === name)?.type ?? null)}
                columnKinds={data.columns.map((name) => dateKindOf(columns.find((x) => x.name === name)?.type, d === "oracle"))}
                onAppendRow={editable ? appendRow : undefined}
                pending={pend}
                onPostPending={() => postPending()}
                onCancelPending={cancelPending}
                focusCell={focusCell}
                wheelMovesRow={settings.wheelMovesRow}
                onEditMultiline={() => {
                  if (!cellEditorOpen) toggleCellEditor();
                  setEditorFocus((n) => n + 1);
                }}
                onDeleteRows={editable ? deleteRows : undefined}
                sort={headerSort}
                onSort={toggleSort}
                cellMenuItems={(r, c) => {
                  const uuid = editable ? uuidFit(columns.find((x) => x.name === data.columns[c])?.type) : null;
                  return [
                    ...(uuid
                      ? [
                          {
                            label: uuid === "ok" ? "Generate random UUID" : `Generate random UUID (${uuid})`,
                            disabled: uuid !== "ok",
                            onClick: () => editCell(r, c, randomUuid()),
                          },
                          { separator: true },
                        ]
                      : []),
                    ...(newIndex !== null && r >= newIndex
                      ? []
                      : [
                          { label: "Filter: equals this value", onClick: () => filterBy(r, c, "=") },
                          { label: "Filter: not this value", onClick: () => filterBy(r, c, "<>") },
                        ]),
                    ...(activeCount(fs) ? [{ label: "Clear filter & sort", onClick: () => applyFs(emptyFilterSort()) }] : []),
                  ];
                }}
                onSelectionChange={setSelectedRows}
                onActiveCell={setActiveCell}
                resetKey={loadSeq}
              />
            ) : null}
          </div>
          <CellEditor
            open={cellEditorOpen}
            onToggle={toggleCellEditor}
            focusKey={editorFocus}
            rowDirty={rowDirty}
            onSave={() => postPending()}
            onDiscard={cancelPending}
            onChange={editable && activeCell ? (v) => editCell(activeCell.r, activeCell.c, v) : undefined}
            cell={
              data && activeCell && (data.rows[activeCell.r] || newRows[activeCell.r - data.rows.length]) && activeCell.c < data.columns.length
                ? (() => {
                    const nv = newRows[activeCell.r - data.rows.length];
                    const stored = nv ? null : data.rows[activeCell.r][activeCell.c];
                    const edited = nv ? activeCell.c in nv : !!pend && pend.r === activeCell.r && activeCell.c in pend.values;
                    const raw = nv ? (nv[activeCell.c] ?? null) : edited ? pend!.values[activeCell.c] : stored;
                    const value = raw === DEFAULT_MARK ? null : raw;
                    return {
                      column: data.columns[activeCell.c],
                      label: nv ? "new row" : `row ${(from + activeCell.r + 1).toLocaleString()}`,
                      value,
                      dirty: !!edited && raw !== stored,
                    };
                  })()
                : null
            }
          />
          <div className="statusbar">
            {editable && (
              <>
                <button className="btn small post-btn" onClick={() => postPending()} disabled={!rowDirty} title="Save the edited row (Ctrl+S)">✓</button>
                <button className="btn small" onClick={cancelPending} disabled={!rowDirty} title="Discard the row's edits (Esc)">✕</button>
                <div className="sep" />
              </>
            )}
            <button className="btn small" disabled={page === 0} onClick={afterPost(() => setPage(0))}>⏮</button>
            <button className="btn small" disabled={page === 0} onClick={afterPost(() => setPage((p) => p - 1))}>◀</button>
            <span className="small">
              {data && data.rows.length ? `${(from + 1).toLocaleString()}–${(from + data.rows.length).toLocaleString()}` : "0"}
              {total !== null && ` of ${total.toLocaleString()}`}
            </span>
            <button className="btn small" disabled={pages !== null ? page + 1 >= pages : (data?.rows.length ?? 0) < pageSize} onClick={afterPost(() => setPage((p) => p + 1))}>▶</button>
            <button className="btn small" disabled={pages === null || page + 1 >= pages} onClick={afterPost(() => pages && setPage(pages - 1))}>⏭</button>
            <select value={pageSize} onChange={(e) => { const n = Number(e.target.value); afterPost(() => { setPage(0); setPageSize(n); })(); }}>
              {[...new Set([...PAGE_SIZES, pageSize])].sort((a, b) => a - b).map((n) => (
                <option key={n} value={n}>{n} / page</option>
              ))}
            </select>
            <span className="muted small ellipsis">
              {objectType === "view"
                ? "View (read-only)"
                : rowDirty
                  ? "Row edited: move to another row or press Ctrl+S to save, Esc to discard"
                  : editable
                    ? "Type or double-click to edit"
                    : columns.length
                      ? "Read-only: table has no primary key"
                      : ""}
              {status && ` · ${status}`}
            </span>
          </div>
        </>
      )}

      {view === "structure" && (
        <div className="grid-wrap">
          {structure ? <DataGrid columns={structure.columns} rows={structure.rows} /> : <div className="results-placeholder"><span className="spinner" /> Loading…</div>}
        </div>
      )}

      {view === "ddl" && (
        <div className="ddl">
          <CodeMirror value={ddl} readOnly height="100%" theme={dark ? "dark" : "light"} extensions={[sqlLang()]} basicSetup={{ foldGutter: false }} />
        </div>
      )}

      {inserting && (
        <InsertRowDialog
          columns={columns}
          onCancel={() => setInserting(false)}
          onInsert={async (values) => {
            const ok = await runChange(D.insertSql(d, qualified, values));
            if (ok) {
              setInserting(false);
              setError(null);
              loadData();
            }
          }}
        />
      )}
    </div>
  );
}

/** A version 4 UUID, e.g. 3f0c9d4e-8a1b-4c2d-9e7f-0a1b2c3d4e5f. */
function randomUuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Whether a column can hold a UUID: null = not a text-like type (no menu item),
 * "ok", or the reason it's too short (item shown disabled).
 */
function uuidFit(type: string | undefined): string | null {
  const t = (type ?? "").toLowerCase();
  if (!/char|text|uuid|uniqueidentifier|clob|string/.test(t) || /binary|blob/.test(t)) return null;
  const len = t.match(/\((\d+)/);
  if (len && Number(len[1]) < 36) return `column too short: ${len[1]} < 36 chars`;
  return "ok";
}

function InsertRowDialog({
  columns,
  onCancel,
  onInsert,
}: {
  columns: ColumnInfo[];
  onCancel: () => void;
  onInsert: (values: { column: string; value: string | null }[]) => void;
}) {
  // mode: "default" leaves the column out of the INSERT.
  const [vals, setVals] = useState<Record<string, { mode: "default" | "null" | "value"; value: string }>>(
    () => Object.fromEntries(columns.map((c) => [c.name, { mode: "default", value: "" }])),
  );
  const set = (name: string, patch: Partial<{ mode: "default" | "null" | "value"; value: string }>) =>
    setVals((v) => ({ ...v, [name]: { ...v[name], ...patch } }));

  return (
    <div className="modal-backdrop">
      <div className="modal wide">
        <DialogHead title="Add row" onClose={onCancel} />
        <div className="modal-body">
          <div className="insert-grid">
            {columns.map((c) => (
              <div key={c.name} className="insert-row">
                <label title={c.type}>
                  {c.name} {c.key === "PRI" && <span className="badge">PK</span>}
                  <div className="muted small">{c.type}{c.nullable === "NO" ? " · not null" : ""}{c.default ? ` · default ${c.default}` : ""}</div>
                </label>
                <input
                  value={vals[c.name].value}
                  placeholder={vals[c.name].mode === "null" ? "NULL" : vals[c.name].mode === "default" ? "(default)" : ""}
                  disabled={vals[c.name].mode === "null"}
                  onChange={(e) => set(c.name, { value: e.target.value, mode: "value" })}
                />
                <select value={vals[c.name].mode} onChange={(e) => set(c.name, { mode: e.target.value as "default" | "null" | "value" })}>
                  <option value="default">Default</option>
                  <option value="value">Value</option>
                  <option value="null">NULL</option>
                </select>
              </div>
            ))}
          </div>
          <div className="modal-actions">
            <div className="spacer" />
            <button className="btn" onClick={onCancel}>Cancel</button>
            <button
              className="btn primary"
              onClick={() =>
                onInsert(
                  columns
                    .filter((c) => vals[c.name].mode !== "default")
                    .map((c) => ({ column: c.name, value: vals[c.name].mode === "null" ? null : vals[c.name].value })),
                )
              }
            >
              Insert
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
