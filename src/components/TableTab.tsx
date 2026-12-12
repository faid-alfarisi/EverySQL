import { useCallback, useEffect, useMemo, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { sql as sqlLang } from "@codemirror/lang-sql";
import { ask } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, QueryResult } from "../types";
import { errorText, queryOne } from "../api";
import * as D from "../dialect";
import { DataGrid } from "./DataGrid";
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
}

interface ColumnInfo {
  name: string;
  type: string;
  nullable: string;
  default: string | null;
  key: string;
}

export function TableTab({ conn, database, schema, table, objectType, onOpenQuery, onDesign }: Props) {
  const d = conn.driver;
  const qualified = D.qualifiedName(d, database, schema, table);
  const sdb = D.sessionDb(d, database);
  const dark = useDarkMode();

  const [view, setView] = useState<"data" | "structure" | "ddl">("data");
  const [structure, setStructure] = useState<QueryResult | null>(null);
  const [data, setData] = useState<QueryResult | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(200);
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

  const commitEdit = async (r: number, c: number, value: string | null) => {
    if (!data) return false;
    const row = data.rows[r];
    const ok = await runChange(D.updateSql(d, qualified, data.columns[c], value, keyOf(row)));
    if (ok) {
      setError(null);
      const rows = data.rows.slice();
      rows[r] = row.map((v, i) => (i === c ? value : v));
      setData({ ...data, rows });
    }
    return ok;
  };

  const deleteRows = async (list: number[]) => {
    if (!data || !list.length) return;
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

  const applyFs = (next: FilterSortState) => {
    setPage(0);
    setFs(next);
  };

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
            <button className="btn" onClick={loadData} title="Refresh">⟳ Refresh</button>
            {objectType === "table" && (
              <>
                <button className="btn" onClick={() => setInserting(true)} disabled={!columns.length}>＋ Add row</button>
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
            <button className="btn" onClick={() => onOpenQuery(D.selectPageSql(d, qualified, { limit: pageSize, offset: from, where, orderBy }))} title="Open this query in a new query tab">
              SQL
            </button>
          </div>
          {showFs && (
            <FilterSortPanel driver={d} columns={data?.columns.length ? data.columns : columns.map((c) => c.name)} value={fs} onApply={applyFs} />
          )}
          {error && <pre className="error-banner" onClick={() => setError(null)} title="Click to dismiss">{error}</pre>}
          <div className="grid-wrap">
            {loading && !data ? (
              <div className="results-placeholder"><span className="spinner" /> Loading…</div>
            ) : data ? (
              <DataGrid
                columns={data.columns}
                rows={data.rows}
                rowNumberOffset={from}
                onCommitEdit={editable ? commitEdit : undefined}
                onDeleteRows={editable ? deleteRows : undefined}
                sort={headerSort}
                onSort={toggleSort}
                cellMenuItems={(r, c) => [
                  { label: "Filter: equals this value", onClick: () => filterBy(r, c, "=") },
                  { label: "Filter: not this value", onClick: () => filterBy(r, c, "<>") },
                  ...(activeCount(fs) ? [{ label: "Clear filter & sort", onClick: () => applyFs(emptyFilterSort()) }] : []),
                ]}
                onSelectionChange={setSelectedRows}
                resetKey={loadSeq}
              />
            ) : null}
          </div>
          <div className="statusbar">
            <button className="btn small" disabled={page === 0} onClick={() => setPage(0)}>⏮</button>
            <button className="btn small" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>◀</button>
            <span className="small">
              {data && data.rows.length ? `${(from + 1).toLocaleString()}–${(from + data.rows.length).toLocaleString()}` : "0"}
              {total !== null && ` of ${total.toLocaleString()}`}
            </span>
            <button className="btn small" disabled={pages !== null ? page + 1 >= pages : (data?.rows.length ?? 0) < pageSize} onClick={() => setPage((p) => p + 1)}>▶</button>
            <button className="btn small" disabled={pages === null || page + 1 >= pages} onClick={() => pages && setPage(pages - 1)}>⏭</button>
            <select value={pageSize} onChange={(e) => { setPage(0); setPageSize(Number(e.target.value)); }}>
              {[100, 200, 500, 1000, 5000].map((n) => (
                <option key={n} value={n}>{n} / page</option>
              ))}
            </select>
            <span className="muted small ellipsis">
              {objectType === "view" ? "View (read-only)" : editable ? "Double-click a cell to edit" : columns.length ? "Read-only: table has no primary key" : ""}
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
