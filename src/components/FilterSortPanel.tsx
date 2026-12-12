import { useState } from "react";
import type { Driver } from "../types";
import { quoteIdent, quoteLiteral } from "../dialect";

export const OPERATORS = [
  { id: "=", label: "=" },
  { id: "<>", label: "≠" },
  { id: "<", label: "<" },
  { id: "<=", label: "≤" },
  { id: ">", label: ">" },
  { id: ">=", label: "≥" },
  { id: "contains", label: "contains" },
  { id: "not contains", label: "does not contain" },
  { id: "begins", label: "begins with" },
  { id: "ends", label: "ends with" },
  { id: "in", label: "is in list" },
  { id: "not in", label: "is not in list" },
  { id: "between", label: "is between" },
  { id: "null", label: "is NULL" },
  { id: "not null", label: "is not NULL" },
  { id: "empty", label: "is empty" },
  { id: "not empty", label: "is not empty" },
] as const;

export type Op = (typeof OPERATORS)[number]["id"];
const NO_VALUE: Op[] = ["null", "not null", "empty", "not empty"];

export interface FilterRule {
  id: number;
  enabled: boolean;
  column: string;
  op: Op;
  value: string;
  value2: string;
}

export interface SortRule {
  column: string;
  desc: boolean;
}

export interface FilterSortState {
  mode: "builder" | "text";
  match: "AND" | "OR";
  rules: FilterRule[];
  sorts: SortRule[];
  whereText: string;
  orderText: string;
}

export const emptyFilterSort = (): FilterSortState => ({
  mode: "builder",
  match: "AND",
  rules: [],
  sorts: [],
  whereText: "",
  orderText: "",
});

let ruleSeq = 0;
export const newRule = (column: string, op: Op = "=", value = ""): FilterRule => ({
  id: ++ruleSeq,
  enabled: true,
  column,
  op,
  value,
  value2: "",
});

/** The column as text, so LIKE works on numbers and dates too. */
function asText(d: Driver, col: string) {
  switch (d) {
    case "postgres":
      return `CAST(${col} AS TEXT)`;
    case "mssql":
      return `CAST(${col} AS NVARCHAR(MAX))`;
    case "oracle":
      return `TO_CHAR(${col})`;
    default:
      return col;
  }
}

function ruleSql(d: Driver, r: FilterRule): string | null {
  const col = quoteIdent(d, r.column);
  const lit = (v: string) => quoteLiteral(d, v);
  const like = (pattern: string, not = false) => `${asText(d, col)} ${not ? "NOT LIKE" : "LIKE"} ${lit(pattern)}`;
  const list = (v: string) =>
    v
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x !== "")
      .map(lit)
      .join(", ");
  switch (r.op) {
    case "null":
      return `${col} IS NULL`;
    case "not null":
      return `${col} IS NOT NULL`;
    case "empty":
      return d === "oracle" ? `${col} IS NULL` : `${asText(d, col)} = ''`;
    case "not empty":
      return d === "oracle" ? `${col} IS NOT NULL` : `${asText(d, col)} <> ''`;
    case "contains":
      return like(`%${r.value}%`);
    case "not contains":
      return like(`%${r.value}%`, true);
    case "begins":
      return like(`${r.value}%`);
    case "ends":
      return like(`%${r.value}`);
    case "in":
    case "not in": {
      const items = list(r.value);
      if (!items) return null;
      return `${col} ${r.op === "in" ? "IN" : "NOT IN"} (${items})`;
    }
    case "between":
      return `${col} BETWEEN ${lit(r.value)} AND ${lit(r.value2)}`;
    default:
      return `${col} ${r.op} ${lit(r.value)}`;
  }
}

export function buildWhere(d: Driver, s: FilterSortState): string {
  if (s.mode === "text") return s.whereText.trim();
  const parts = s.rules
    .filter((r) => r.enabled && r.column)
    .map((r) => ruleSql(d, r))
    .filter((x): x is string => !!x);
  if (parts.length <= 1) return parts[0] ?? "";
  return parts.map((p) => `(${p})`).join(` ${s.match} `);
}

export function buildOrder(d: Driver, s: FilterSortState): string {
  if (s.mode === "text") return s.orderText.trim();
  return s.sorts
    .filter((x) => x.column)
    .map((x) => `${quoteIdent(d, x.column)}${x.desc ? " DESC" : " ASC"}`)
    .join(", ");
}

export function activeCount(s: FilterSortState): number {
  if (s.mode === "text") return (s.whereText.trim() ? 1 : 0) + (s.orderText.trim() ? 1 : 0);
  return s.rules.filter((r) => r.enabled).length + s.sorts.length;
}

export function FilterSortPanel({
  driver,
  columns,
  value,
  onApply,
}: {
  driver: Driver;
  columns: string[];
  /** The applied state; the panel edits a draft copy until Apply. */
  value: FilterSortState;
  onApply: (s: FilterSortState) => void;
}) {
  const [draft, setDraft] = useState<FilterSortState>(value);
  const [lastValue, setLastValue] = useState(value);
  // Follow outside changes (header click, "filter by this value").
  if (value !== lastValue) {
    setLastValue(value);
    setDraft(value);
  }

  const set = (patch: Partial<FilterSortState>) => setDraft((d) => ({ ...d, ...patch }));
  const setRule = (id: number, patch: Partial<FilterRule>) =>
    set({ rules: draft.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
  const setSort = (i: number, patch: Partial<SortRule>) =>
    set({ sorts: draft.sorts.map((s, k) => (k === i ? { ...s, ...patch } : s)) });

  const switchMode = (mode: "builder" | "text") => {
    if (mode === draft.mode) return;
    if (mode === "text") {
      // Carry the builder's result over so it can be tweaked by hand.
      set({
        mode,
        whereText: draft.whereText || buildWhere(driver, { ...draft, mode: "builder" }),
        orderText: draft.orderText || buildOrder(driver, { ...draft, mode: "builder" }),
      });
    } else set({ mode });
  };

  const apply = () => onApply(draft);
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement && e.shiftKey)) {
      e.preventDefault();
      apply();
    }
  };

  return (
    <div className="fs-panel" onKeyDown={onEnter}>
      <div className="fs-section">
        <div className="fs-head">
          <span className="fs-title">Filter</span>
          {draft.mode === "builder" && draft.rules.length > 1 && (
            <select value={draft.match} onChange={(e) => set({ match: e.target.value as "AND" | "OR" })} className="small-select">
              <option value="AND">Match all (AND)</option>
              <option value="OR">Match any (OR)</option>
            </select>
          )}
          <div className="spacer" />
          <div className="segmented" role="radiogroup" aria-label="Filter mode">
            <button className={draft.mode === "builder" ? "active" : ""} onClick={() => switchMode("builder")}>Builder</button>
            <button className={draft.mode === "text" ? "active" : ""} onClick={() => switchMode("text")}>Text</button>
          </div>
        </div>

        {draft.mode === "builder" ? (
          <div className="fs-rules">
            {draft.rules.map((r) => (
              <div key={r.id} className={"fs-rule" + (r.enabled ? "" : " disabled")}>
                <input type="checkbox" checked={r.enabled} onChange={(e) => setRule(r.id, { enabled: e.target.checked })} title="Enable" />
                <select value={r.column} onChange={(e) => setRule(r.id, { column: e.target.value })}>
                  {columns.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <select value={r.op} onChange={(e) => setRule(r.id, { op: e.target.value as Op })}>
                  {OPERATORS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
                {!NO_VALUE.includes(r.op) && (
                  <input
                    className="fs-value"
                    value={r.value}
                    placeholder={r.op === "in" || r.op === "not in" ? "a, b, c" : "value"}
                    onChange={(e) => setRule(r.id, { value: e.target.value })}
                  />
                )}
                {r.op === "between" && (
                  <>
                    <span className="muted">and</span>
                    <input className="fs-value" value={r.value2} onChange={(e) => setRule(r.id, { value2: e.target.value })} />
                  </>
                )}
                <button className="btn small ghost" onClick={() => set({ rules: draft.rules.filter((x) => x.id !== r.id) })} title="Remove">✕</button>
              </div>
            ))}
            <button className="btn small add" onClick={() => set({ rules: [...draft.rules, newRule(columns[0] ?? "")] })} disabled={!columns.length}>
              ＋ Add condition
            </button>
          </div>
        ) : (
          <div className="fs-text">
            <span className="muted small">WHERE</span>
            <textarea
              value={draft.whereText}
              onChange={(e) => set({ whereText: e.target.value })}
              placeholder="e.g. status = 'active' AND created_at >= '2026-01-01'"
              spellCheck={false}
              rows={2}
            />
          </div>
        )}
      </div>

      <div className="fs-section">
        <div className="fs-head"><span className="fs-title">Sort by</span></div>
        {draft.mode === "builder" ? (
          <div className="fs-sorts">
            {draft.sorts.map((s, i) => (
              <div key={i} className="fs-sort">
                <select value={s.column} onChange={(e) => setSort(i, { column: e.target.value })}>
                  {columns.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <button className="btn small" onClick={() => setSort(i, { desc: !s.desc })} title="Toggle direction">
                  {s.desc ? "▼ DESC" : "▲ ASC"}
                </button>
                <button className="btn small ghost" onClick={() => set({ sorts: draft.sorts.filter((_, k) => k !== i) })} title="Remove">✕</button>
              </div>
            ))}
            <button
              className="btn small add"
              disabled={!columns.length}
              onClick={() => {
                const unused = columns.find((c) => !draft.sorts.some((s) => s.column === c)) ?? columns[0];
                set({ sorts: [...draft.sorts, { column: unused, desc: false }] });
              }}
            >
              ＋ Add sort
            </button>
          </div>
        ) : (
          <div className="fs-text">
            <span className="muted small">ORDER BY</span>
            <input value={draft.orderText} onChange={(e) => set({ orderText: e.target.value })} placeholder="e.g. created_at DESC, id" spellCheck={false} />
          </div>
        )}
      </div>

      <div className="fs-actions">
        <button className="btn primary" onClick={apply}>Apply filter & sort</button>
        <button
          className="btn"
          onClick={() => {
            const cleared = { ...emptyFilterSort(), mode: draft.mode };
            setDraft(cleared);
            onApply(cleared);
          }}
        >
          Clear
        </button>
        <span className="muted small">or press Enter</span>
      </div>
    </div>
  );
}
