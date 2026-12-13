import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig } from "../types";
import { errorText } from "../api";
import {
  defaultLength,
  designSql,
  emptyField,
  fieldChanged,
  indexColumnName,
  loadDesign,
  newDesign,
  newKey,
  runPlan,
  TYPE_SUGGESTIONS,
  type Design,
  type Field,
  type Index,
  type IndexKind,
} from "../design";

interface Props {
  conn: ConnectionConfig;
  database: string;
  schema: string | null;
  /** null = designing a new table. */
  table: string | null;
  active: boolean;
  onSaved: (table: string) => void;
  onDirty: (dirty: boolean) => void;
  onOpenQuery: (sql: string) => void;
}

type View = "fields" | "indexes" | "sql";

export function DesignTab({ conn, database, schema, table, active, onSaved, onDirty, onOpenQuery }: Props) {
  const d = conn.driver;
  const isMy = d === "mysql" || d === "mariadb";
  const [orig, setOrig] = useState<Design | null>(null);
  const [cur, setCur] = useState<Design>(() => newDesign(d));
  const [loading, setLoading] = useState(table !== null);
  const [view, setView] = useState<View>("fields");
  const [selField, setSelField] = useState(0);
  const [selIndex, setSelIndex] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  const load = useCallback(
    async (name: string) => {
      setLoading(true);
      setError(null);
      try {
        const design = await loadDesign(conn, database, schema, name);
        if (!design.fields.length) throw new Error(`Table “${name}” was not found.`);
        setOrig(design);
        setCur(structuredClone(design));
        setSelField((i) => Math.min(i, design.fields.length - 1));
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoading(false);
      }
    },
    [conn, database, schema],
  );

  useEffect(() => {
    if (table !== null) load(table);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const target = { d, db: database, schema };
  const plan = useMemo(() => designSql(target, orig, cur), [orig, cur]); // eslint-disable-line react-hooks/exhaustive-deps
  const isNew = orig === null;
  const dirty = isNew ? cur.table.trim() !== "" || cur.fields.length > 1 || cur.fields[0]?.name !== "id" : plan.statements.length > 0 || plan.problems.length > 0;

  useEffect(() => {
    onDirty(dirty && !loading);
  }, [dirty, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- edits

  const origField = useMemo(() => new Map((orig?.fields ?? []).map((f) => [f.key, f])), [orig]);
  const pkCount = cur.fields.filter((f) => f.pk > 0).length;

  const setFields = (fn: (fs: Field[]) => Field[]) => setCur((c) => ({ ...c, fields: fn(c.fields) }));

  const updateField = (i: number, patch: Partial<Field>) =>
    setCur((c) => {
      const before = c.fields[i];
      const next = { ...before, ...patch };
      if (patch.type !== undefined && !before.length && !before.scale) {
        const dl = defaultLength(d, patch.type);
        if (dl) Object.assign(next, dl);
      }
      if (patch.autoInc) {
        next.notNull = true;
        next.default = "";
      }
      // Keep index column lists in step with a rename.
      let indexes = c.indexes;
      if (patch.name !== undefined && before.name && before.name !== patch.name) {
        indexes = c.indexes.map((ix) => ({
          ...ix,
          columns: ix.columns.map((col) => (indexColumnName(col) === before.name ? col.replace(before.name, patch.name!) : col)),
        }));
      }
      return { ...c, indexes, fields: c.fields.map((f, j) => (j === i ? next : f)) };
    });

  const addField = (at?: number) => {
    const i = at ?? cur.fields.length;
    setFields((fs) => [...fs.slice(0, i), emptyField(d), ...fs.slice(i)]);
    setSelField(i);
    setView("fields");
    setTimeout(() => rootRef.current?.querySelector<HTMLInputElement>(`[data-row="${i}"] input`)?.focus());
  };

  // Leaving a new last field that is still completely empty (↑ or a click on
  // another field) drops it again; anything filled in keeps it.
  const prevSelKey = useRef<string | null>(null);
  useEffect(() => {
    const left = prevSelKey.current;
    prevSelKey.current = cur.fields[selField]?.key ?? null;
    const last = cur.fields[cur.fields.length - 1];
    if (!left || !last || last.key !== left || prevSelKey.current === left || cur.fields.length < 2) return;
    const blank = !last.name.trim() && !last.type.trim() && !last.length.trim() && !last.scale.trim() && !last.default.trim() && !last.comment.trim() && !last.notNull && !last.autoInc && !last.pk;
    if (blank && !origField.has(last.key)) setFields((fs) => fs.filter((f) => f.key !== left));
  }, [selField]); // eslint-disable-line react-hooks/exhaustive-deps

  /** ↑/↓ in the fields grid move to the same box one field up or down; ↓ on the last field adds one (like Navicat). */
  const onFieldKey = (e: React.KeyboardEvent<HTMLTableSectionElement>) => {
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const el = e.target as HTMLInputElement;
    // The type box keeps its arrows for picking from the type suggestions.
    if (el.tagName !== "INPUT" || el.list) return;
    const tr = el.closest("tr");
    const td = el.closest("td");
    if (!tr || !td) return;
    const i = Number(tr.dataset.row);
    const col = Array.from(tr.children).indexOf(td) + 1;
    const j = i + (e.key === "ArrowDown" ? 1 : -1);
    e.preventDefault();
    if (j < 0) return;
    if (j >= cur.fields.length) {
      const last = cur.fields[cur.fields.length - 1];
      // Don't pile up empty fields.
      if (last && !last.name.trim() && !last.type.trim()) return;
      setFields((fs) => [...fs, emptyField(d)]);
    }
    setSelField(j);
    setTimeout(() => {
      const row = rootRef.current?.querySelector(`[data-row="${j}"]`);
      const box = row?.querySelector<HTMLInputElement>(`td:nth-child(${col}) input`);
      (box && !box.disabled ? box : row?.querySelector<HTMLInputElement>("input"))?.focus();
    });
  };

  const deleteField = () => {
    if (!cur.fields[selField]) return;
    const gone = cur.fields[selField];
    setCur((c) => {
      const fields = c.fields.filter((_, j) => j !== selField);
      // Renumber the primary key.
      const pk = fields.filter((f) => f.pk > 0).sort((a, b) => a.pk - b.pk);
      return {
        ...c,
        fields: fields.map((f) => (f.pk > 0 ? { ...f, pk: pk.indexOf(f) + 1 } : f)),
        indexes: c.indexes.map((ix) => ({ ...ix, columns: ix.columns.filter((col) => indexColumnName(col) !== gone.name) })).filter((ix) => ix.columns.length || ix.locked),
      };
    });
    setSelField((i) => Math.max(0, Math.min(i, cur.fields.length - 2)));
  };

  const togglePk = (i: number) =>
    setFields((fs) => {
      const f = fs[i];
      if (f.pk > 0) return fs.map((x) => (x === f ? { ...x, pk: 0 } : x.pk > f.pk ? { ...x, pk: x.pk - 1 } : x));
      const n = Math.max(0, ...fs.map((x) => x.pk)) + 1;
      return fs.map((x) => (x === f ? { ...x, pk: n, notNull: true } : x));
    });

  const move = (delta: number) => {
    const j = selField + delta;
    if (j < 0 || j >= cur.fields.length) return;
    setFields((fs) => {
      const n = fs.slice();
      [n[selField], n[j]] = [n[j], n[selField]];
      return n;
    });
    setSelField(j);
  };

  // Reordering existing fields is only possible where the database supports it.
  const canMove = isNew || isMy || d === "sqlite" || !origField.has(cur.fields[selField]?.key ?? "");

  const setIndexes = (fn: (xs: Index[]) => Index[]) => setCur((c) => ({ ...c, indexes: fn(c.indexes) }));
  const updateIndex = (i: number, patch: Partial<Index>) => setIndexes((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const addIndex = () => {
    const base = cur.table || "table";
    let n = cur.indexes.length + 1;
    while (cur.indexes.some((x) => x.name === `idx_${base}_${n}`)) n++;
    const col = cur.fields[selField]?.name;
    setIndexes((xs) => [...xs, { key: newKey(), name: col ? `idx_${base}_${col}` : `idx_${base}_${n}`, kind: "INDEX", columns: col ? [col] : [], constraint: false, locked: false }]);
    setSelIndex(cur.indexes.length);
    setView("indexes");
  };
  const deleteIndex = () => {
    setIndexes((xs) => xs.filter((_, j) => j !== selIndex));
    setSelIndex((i) => Math.max(0, i - 1));
  };

  // ---------------------------------------------------------------- save

  const save = async () => {
    if (saving || loading) return;
    if (plan.problems.length) {
      setView("sql");
      return;
    }
    if (!plan.statements.length) {
      setStatus("Nothing to save.");
      return;
    }
    if (plan.destructive.length) {
      const ok = await ask(`Saving permanently deletes:\n\n• ${plan.destructive.join("\n• ")}\n\nThis cannot be undone.`, { title: "Delete fields", kind: "warning" });
      if (!ok) return;
    }
    setError(null);
    setSaving("Saving…");
    try {
      await runPlan(conn, database, plan.statements, (i) => setSaving(`Saving… ${i + 1}/${plan.statements.length}`));
      const name = cur.table.trim();
      setStatus(`Saved ${new Date().toLocaleTimeString()}`);
      onSaved(name);
      await load(name);
    } catch (e) {
      setError(errorText(e));
      // Some statements may already be applied (no transaction): show what's really there now.
      if ((e as { applied?: boolean }).applied && orig) await load(orig.table);
    } finally {
      setSaving(null);
    }
  };

  const revert = () => {
    if (orig) setCur(structuredClone(orig));
    else setCur(newDesign(d));
    setError(null);
    setStatus("");
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      save();
    }
  };

  // Ctrl+S also when focus is outside the tab's inputs.
  useEffect(() => {
    if (!active) return;
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && !rootRef.current?.contains(document.activeElement)) {
        e.preventDefault();
        save();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  });

  // ---------------------------------------------------------------- render

  const sqlText = plan.statements.map((s) => s + (/^BEGIN|^COMMIT|^PRAGMA/i.test(s) ? ";" : ";")).join("\n\n");
  const hasComments = d !== "sqlite";
  const kinds: IndexKind[] = isMy ? ["INDEX", "UNIQUE", "FULLTEXT"] : ["INDEX", "UNIQUE"];

  if (loading && !orig && table !== null)
    return (
      <div className="design-tab">
        <div className="results-placeholder"><span className="spinner" /> Loading table design…</div>
      </div>
    );

  return (
    <div className="design-tab" ref={rootRef} onKeyDown={onKeyDown}>
      <div className="toolbar">
        <button className="btn primary" onClick={save} disabled={!!saving || (!dirty && !isNew)} title="Save (Ctrl+S)">
          💾 {saving ?? (isNew ? "Create table" : "Save")}
        </button>
        <button className="btn" onClick={revert} disabled={!!saving || !dirty} title="Discard unsaved changes">↺ Revert</button>
        <div className="sep" />
        {view !== "indexes" ? (
          <>
            <button className="btn" onClick={() => addField()}>＋ Add field</button>
            <button className="btn" onClick={() => addField(selField)} disabled={!cur.fields.length} title="Insert a field above the selected one">⤒ Insert field</button>
            <button className="btn" onClick={deleteField} disabled={!cur.fields.length}>− Delete field</button>
            <button className="btn" onClick={() => togglePk(selField)} disabled={!cur.fields[selField]} title="Add or remove the selected field from the primary key">🔑 Primary key</button>
            <button className="btn" onClick={() => move(-1)} disabled={!canMove || selField === 0} title={canMove ? "Move up" : "This database can't reorder existing fields"}>↑ Move up</button>
            <button className="btn" onClick={() => move(1)} disabled={!canMove || selField >= cur.fields.length - 1} title={canMove ? "Move down" : "This database can't reorder existing fields"}>↓ Move down</button>
          </>
        ) : (
          <>
            <button className="btn" onClick={addIndex}>＋ Add index</button>
            <button className="btn" onClick={deleteIndex} disabled={!cur.indexes.length}>− Delete index</button>
          </>
        )}
        <div className="spacer" />
        {status && !dirty && <span className="muted small">{status}</span>}
      </div>

      <div className="design-head">
        <label>Table name</label>
        <input value={cur.table} onChange={(e) => setCur((c) => ({ ...c, table: e.target.value }))} placeholder="new_table" spellCheck={false} autoFocus={isNew} />
        {isMy && (
          <>
            <label title="The id the next inserted row gets (AUTO_INCREMENT). MySQL won't set it below the highest id already used.">Auto increment</label>
            <input
              className="design-autoinc"
              value={cur.autoIncrement ?? ""}
              onChange={(e) => setCur((c) => ({ ...c, autoIncrement: e.target.value.replace(/\D/g, "") }))}
              placeholder="1"
              inputMode="numeric"
              spellCheck={false}
            />
          </>
        )}
        <span className="muted small">
          in {schema ? `${database}.${schema}` : database} · {conn.name}
        </span>
      </div>

      <div className="subtabs">
        {(["fields", "indexes", "sql"] as View[]).map((v) => (
          <button key={v} className={"subtab" + (view === v ? " active" : "")} onClick={() => setView(v)}>
            {v === "fields" ? `Fields (${cur.fields.length})` : v === "indexes" ? `Indexes (${cur.indexes.length})` : "SQL Preview"}
            {v === "sql" && plan.problems.length > 0 && <span className="pill danger-pill">{plan.problems.length}</span>}
            {v === "sql" && !plan.problems.length && plan.statements.length > 0 && <span className="pill">{plan.statements.length}</span>}
          </button>
        ))}
      </div>

      {error && <pre className="error-banner">{error}</pre>}

      {view === "fields" && (
        <div className="design-scroll">
          <table className="design-grid">
            <thead>
              <tr>
                <th className="mark" />
                <th style={{ width: 200 }}>Name</th>
                <th style={{ width: 160 }}>Type</th>
                <th className={"num" + (isMy ? " lenvals" : "")} title={isMy ? "Length, or for enum and set the allowed values: 'A','B','C'" : undefined}>
                  {isMy ? "Length / Values" : "Length"}
                </th>
                <th className="num">Decimals</th>
                <th className="chk">Not null</th>
                <th className="chk">Auto inc</th>
                <th className="chk">Key</th>
                <th style={{ width: 180 }}>Default</th>
                {hasComments && <th>Comment</th>}
              </tr>
            </thead>
            <tbody onKeyDown={onFieldKey}>
              {cur.fields.map((f, i) => {
                const o = origField.get(f.key);
                const state = isNew ? "" : !o ? "added" : fieldChanged(o, f) ? "changed" : "";
                return (
                  <tr key={f.key} data-row={i} className={(selField === i ? "selected " : "") + state} onMouseDown={() => setSelField(i)}>
                    <td className="mark" title={state === "added" ? "New field" : state === "changed" ? "Changed" : undefined}>
                      {state === "added" ? "+" : state === "changed" ? "●" : ""}
                    </td>
                    <td><input value={f.name} onChange={(e) => updateField(i, { name: e.target.value })} spellCheck={false} placeholder="field name" /></td>
                    <td>
                      <input list={`types-${d}`} value={f.type} onChange={(e) => updateField(i, { type: e.target.value })} spellCheck={false} disabled={!!f.generated && d === "mssql"} />
                    </td>
                    <td className={"num" + (isMy ? " lenvals" : "")}>
                      {isMy && /^(enum|set)$/i.test(f.type.trim()) ? (
                        <input
                          value={f.length}
                          onChange={(e) => updateField(i, { length: e.target.value })}
                          spellCheck={false}
                          placeholder="'A','B','C'"
                          title={`The allowed values, each in single quotes: 'A','B','C'`}
                        />
                      ) : (
                        <input value={f.length} onChange={(e) => updateField(i, { length: e.target.value })} spellCheck={false} />
                      )}
                    </td>
                    <td className="num"><input value={f.scale} onChange={(e) => updateField(i, { scale: e.target.value })} spellCheck={false} /></td>
                    <td className="chk"><input type="checkbox" checked={f.notNull} onChange={(e) => updateField(i, { notNull: e.target.checked })} /></td>
                    <td className="chk"><input type="checkbox" checked={f.autoInc} onChange={(e) => updateField(i, { autoInc: e.target.checked })} disabled={!!f.generated} /></td>
                    <td className="chk key-cell" onClick={() => togglePk(i)} title={f.pk ? "In the primary key (click to remove)" : "Click to add to the primary key"}>
                      {f.pk > 0 ? (
                        <span className="pk-on">🔑{pkCount > 1 && <sub>{f.pk}</sub>}</span>
                      ) : (
                        <span className="pk-off">🔑</span>
                      )}
                    </td>
                    <td>
                      {f.generated ? (
                        <input value={`= ${f.generated}`} disabled title="Computed field" />
                      ) : (
                        <input
                          value={f.default}
                          onChange={(e) => updateField(i, { default: e.target.value })}
                          disabled={f.autoInc}
                          placeholder={f.autoInc ? "auto" : ""}
                          title="An SQL expression: 0, 'text', CURRENT_TIMESTAMP, NULL…"
                          spellCheck={false}
                        />
                      )}
                    </td>
                    {hasComments && <td><input value={f.comment} onChange={(e) => updateField(i, { comment: e.target.value })} /></td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <button className="btn small add design-add" onClick={() => addField()}>＋ Add field</button>
          <p className="hint design-hint">Default is an SQL expression: write <code>'text'</code> with quotes for text, <code>0</code>, <code>NULL</code> or a function such as <code>CURRENT_TIMESTAMP</code>.
            {isMy && (
              <>
                {" "}For <code>enum</code> and <code>set</code>, put the allowed values in Length / Values: <code>'A','B','C'</code>.
              </>
            )}
          </p>
          <datalist id={`types-${d}`}>
            {TYPE_SUGGESTIONS[d].map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
        </div>
      )}

      {view === "indexes" && (
        <div className="design-scroll">
          <table className="design-grid narrow">
            <thead>
              <tr>
                <th className="mark" />
                <th style={{ width: "26%" }}>Name</th>
                <th>Fields</th>
                <th style={{ width: 130 }}>Type</th>
              </tr>
            </thead>
            <tbody>
              {cur.indexes.map((ix, i) => {
                const o = orig?.indexes.find((x) => x.key === ix.key);
                const state = isNew ? "" : !o ? "added" : o.name !== ix.name || o.kind !== ix.kind || o.columns.join() !== ix.columns.join() ? "changed" : "";
                const unused = cur.fields.map((f) => f.name).filter((n) => n && !ix.columns.some((c) => indexColumnName(c) === n));
                return (
                  <tr key={ix.key} className={(selIndex === i ? "selected " : "") + state} onMouseDown={() => setSelIndex(i)}>
                    <td className="mark">{state === "added" ? "+" : state === "changed" ? "●" : ""}</td>
                    <td><input value={ix.name} onChange={(e) => updateIndex(i, { name: e.target.value })} spellCheck={false} disabled={ix.locked} /></td>
                    <td>
                      {ix.locked ? (
                        <span className="muted small" title={ix.def}>{ix.columns.join(", ") || "expression"} — special index, can only be deleted</span>
                      ) : (
                        <div className="ix-cols">
                          {ix.columns.map((c, k) => (
                            <span key={k} className="ix-chip">
                              {c}
                              <button onClick={() => updateIndex(i, { columns: ix.columns.filter((_, j) => j !== k) })} title="Remove">×</button>
                            </span>
                          ))}
                          {unused.length > 0 && (
                            <select value="" onChange={(e) => e.target.value && updateIndex(i, { columns: [...ix.columns, e.target.value] })}>
                              <option value="">＋ field</option>
                              {unused.map((n) => (
                                <option key={n} value={n}>{n}</option>
                              ))}
                            </select>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      <select value={ix.kind} onChange={(e) => updateIndex(i, { kind: e.target.value as IndexKind })} disabled={ix.locked}>
                        {kinds.map((k) => (
                          <option key={k} value={k}>{k === "INDEX" ? "Normal" : k === "UNIQUE" ? "Unique" : "Fulltext"}</option>
                        ))}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!cur.indexes.length && <p className="muted design-empty">No indexes besides the primary key.</p>}
          <button className="btn small add design-add" onClick={addIndex}>＋ Add index</button>
        </div>
      )}

      {view === "sql" && (
        <div className="design-scroll design-sql">
          {plan.problems.length > 0 && (
            <div className="design-problems">
              <b>Fix these before saving:</b>
              <ul>{plan.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>
            </div>
          )}
          {plan.notes.length > 0 && (
            <ul className="design-notes">{plan.notes.map((p, i) => <li key={i}>{p}</li>)}</ul>
          )}
          {plan.statements.length ? (
            <>
              <pre className="sql-preview big">{sqlText}</pre>
              <div className="row-actions">
                <button className="btn small" onClick={() => navigator.clipboard.writeText(sqlText)}>Copy SQL</button>
                <button className="btn small" onClick={() => onOpenQuery(sqlText)}>Open in query editor</button>
              </div>
            </>
          ) : (
            !plan.problems.length && <p className="muted">No changes yet.</p>
          )}
        </div>
      )}
    </div>
  );
}
