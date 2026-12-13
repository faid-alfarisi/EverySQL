import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { sql as sqlLang } from "@codemirror/lang-sql";
import { ask } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, QueryResult } from "../types";
import { errorText, queryOne } from "../api";
import * as D from "../dialect";
import { DataGrid } from "./DataGrid";
import { CellEditor } from "./CellEditor";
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
  /** An unsaved row below the data (↓ on the last row), inserted when left with values typed in. */
  const [newRow, setNewRow] = useState(false);
  const [cellEditorOpen, setCellEditorOpen] = useState(() => localStorage.getItem("everysql.cellEditorOpen") === "1");
  const toggleCellEditor = () =>
    setCellEditorOpen((v) => {
      localStorage.setItem("everysql.cellEditorOpen", v ? "0" : "1");
      return !v;
    });

  const columns: ColumnInfo[] = useMemo(() => {
    if (!structure) return [];
    const idx = (n: string) => structure.columns.indexOf(n);
    const [iN, iT, iNu, iD, iK] = ["Name", "Type", "Nullable", "Default", "Key"].map(idx);
    return structure.rows.map((r) => ({
      name: r[iN] ?? "",
      type: r[iT] ?? "",
      nullable: r[iNu] ?? "",
      default: iD >= 0 ? r[iD] : null,
      key: (iK >= 0 ? r[iK] : "") ?? "",
    }));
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
  const newRowRef = useRef(newRow);
  newRowRef.current = newRow;
  const activeRef = useRef(activeCell);
  activeRef.current = activeCell;
  const newIndex = data && newRow ? data.rows.length : null;
  const isNewRow = (r: number) => newRowRef.current && r === (dataRef.current?.rows.length ?? -1);
  const posting = useRef<Promise<boolean> | null>(null);

  /** Only the values that really differ from what's stored. */
  const changesOf = (p: typeof pend) => {
    if (p && isNewRow(p.r)) return Object.entries(p.values).map(([c, v]) => [+c, v] as const);
    const row = p && dataRef.current?.rows[p.r];
    return row ? Object.entries(p.values).filter(([c, v]) => v !== row[+c]).map(([c, v]) => [+c, v] as const) : [];
  };
  const rowDirty = changesOf(pend).length > 0;

  useEffect(() => {
    onDirty?.(rowDirty);
  }, [rowDirty]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Puts an edit in the row buffer (any other row's edits are saved first). */
  const editCell = async (r: number, c: number, value: string | null) => {
    if (!dataRef.current) return false;
    const p = pendRef.current;
    if (p && p.r !== r && !(await postPending())) return false;
    setPend((cur) => ({ r, values: { ...(cur && cur.r === r ? cur.values : {}), [c]: value } }));
    return true;
  };

  /** Saves the pending row as one UPDATE. Resolves false (and keeps the edits) if it fails. */
  const postPending = (): Promise<boolean> => {
    if (posting.current) return posting.current;
    const p = pendRef.current;
    const cur = dataRef.current;
    const changes = changesOf(p);
    if (!cur) return Promise.resolve(true);
    if (!p || !changes.length) {
      // An untouched new row just disappears.
      if (newRowRef.current) setNewRow(false);
      if (p) setPend(null);
      return Promise.resolve(true);
    }
    if (isNewRow(p.r)) {
      const sql = D.insertSql(d, qualified, changes.map(([c, v]) => ({ column: cur.columns[c], value: v })));
      posting.current = runChange(sql).then(async (ok) => {
        posting.current = null;
        if (!ok) return false;
        setError(null);
        setPend(null);
        setNewRow(false);
        setTotal((t) => (t === null ? t : t + 1));
        // Reload to show generated ids and defaults, then go back to where the user moved.
        const at = activeRef.current;
        await loadData();
        if (at) setFocusCell({ r: at.r, c: at.c, n: Date.now() });
        setStatus("Row inserted");
        return true;
      });
      return posting.current;
    }
    const row = cur.rows[p.r];
    const sets = changes.map(([c, v]) => `${D.quoteIdent(d, cur.columns[c])} = ${D.quoteLiteral(d, v)}`).join(", ");
    const sql = `UPDATE ${qualified} SET ${sets} WHERE ${D.whereKey(d, keyOf(row))}`;
    posting.current = runChange(sql).then((ok) => {
      posting.current = null;
      if (ok) {
        setError(null);
        const latest = dataRef.current!;
        const rows = latest.rows.slice();
        rows[p.r] = rows[p.r].map((v, i) => (i in p.values ? p.values[i] : v));
        setData({ ...latest, rows });
        setPend((x) => (x === p ? null : x));
      }
      return ok;
    });
    return posting.current;
  };

  const cancelPending = () => {
    const p = pendRef.current;
    setPend(null);
    if (newRowRef.current) {
      setNewRow(false);
      const last = (dataRef.current?.rows.length ?? 1) - 1;
      if (last >= 0) setFocusCell({ r: last, c: activeRef.current?.c ?? 0, n: Date.now() });
      setStatus("New row discarded");
    } else if (p) setStatus("Edits discarded");
  };

  /** ↓ on the last row: save that row first, then add an empty one below and go to it. */
  const appendRow = async (c: number) => {
    if (!dataRef.current || !(await postPending())) return;
    setNewRow(true);
    setFocusCell({ r: dataRef.current.rows.length, c, n: Date.now() });
  };

  /** Runs `fn` once the pending row is saved (refresh, paging, filtering...). */
  const afterPost = (fn: () => void) => async () => {
    if (await postPending()) fn();
  };

  // Leaving the edited row saves it; if that fails, go back to the row.
  useEffect(() => {
    const p = pendRef.current;
    if (!activeCell) return;
    if (newRowRef.current && activeCell.r !== dataRef.current?.rows.length && !(p && isNewRow(p.r))) {
      setNewRow(false); // left an untouched new row
      return;
    }
    if (!p || activeCell.r === p.r) return;
    postPending().then((ok) => {
      if (!ok) setFocusCell({ r: p.r, c: activeCell.c, n: Date.now() });
    });
  }, [activeCell?.r]); // eslint-disable-line react-hooks/exhaustive-deps

  const deleteRows = async (list: number[]) => {
    if (!data || !list.length) return;
    if (newRow && list.includes(data.rows.length)) {
      cancelPending();
      list = list.filter((r) => r < data.rows.length);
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
            ...(objectType === "table" && columns.length && !newRow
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
                <button className="btn" onClick={() => (editable && data ? appendRow(activeCell?.c ?? 0) : setInserting(true))} disabled={!columns.length || newRow} title={editable ? "Add a row at the bottom (or press ↓ on the last row)" : "Add a row"}>＋ Add row</button>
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
                rows={newRow ? [...data.rows, data.columns.map(() => null)] : data.rows}
                rowNumberOffset={from}
                onCommitEdit={editable ? editCell : undefined}
                newRowIndex={newIndex}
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
                    ...(r === newIndex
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
              data && activeCell && (data.rows[activeCell.r] || activeCell.r === newIndex) && activeCell.c < data.columns.length
                ? (() => {
                    const stored = activeCell.r === newIndex ? null : data.rows[activeCell.r][activeCell.c];
                    const edited = pend && pend.r === activeCell.r && activeCell.c in pend.values;
                    const value = edited ? pend!.values[activeCell.c] : stored;
                    return {
                      column: data.columns[activeCell.c],
                      label: activeCell.r === newIndex ? "new row" : `row ${(from + activeCell.r + 1).toLocaleString()}`,
                      value,
                      dirty: !!edited && value !== stored,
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
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal wide" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Add row</h2>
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
  );
}
