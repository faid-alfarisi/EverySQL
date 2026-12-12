import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type DateKind = "date" | "datetime";

/** Which picker a column type gets, if any. Oracle's DATE carries a time of day. */
export function dateKindOf(type: string | undefined, oracle: boolean): DateKind | null {
  const t = (type ?? "").toLowerCase().trim();
  if (!t) return null;
  if (/^date$/.test(t)) return oracle ? "datetime" : "date";
  if (/datetime|timestamp/.test(t)) return "datetime";
  return null;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

interface Parts {
  y: number;
  m: number; // 0-11
  d: number;
  time: string; // HH:MM:SS
  /** Fraction and time zone of the original value, kept as they were (e.g. ".000000", "+07"). */
  tail: string;
}

function parse(v: string | null): Parts | null {
  const m = (v ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?(.*)$/);
  if (!m) return null;
  return { y: +m[1], m: +m[2] - 1, d: +m[3], time: `${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}`, tail: (m[7] ?? "").trim() };
}

function nowParts(): Parts {
  const n = new Date();
  return { y: n.getFullYear(), m: n.getMonth(), d: n.getDate(), time: `${pad(n.getHours())}:${pad(n.getMinutes())}:${pad(n.getSeconds())}`, tail: "" };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function DatePicker({
  kind,
  value,
  anchor,
  onPick,
  onClose,
}: {
  kind: DateKind;
  value: string | null;
  /** Screen rectangle of the cell to open under. */
  anchor: DOMRect;
  onPick: (value: string) => void;
  onClose: () => void;
}) {
  const initial = parse(value) ?? { ...nowParts(), time: "00:00:00" };
  const [sel, setSel] = useState(initial);
  const [view, setView] = useState({ y: initial.y, m: initial.m });
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 2 });

  // Keep it on screen: flip above the cell when there's no room below.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const left = Math.max(4, Math.min(anchor.left, window.innerWidth - width - 4));
    const top = anchor.bottom + 2 + height > window.innerHeight ? Math.max(4, anchor.top - height - 2) : anchor.bottom + 2;
    setPos({ left, top });
  }, [anchor]);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [onClose]);

  const format = (p: Parts) => {
    const date = `${pad(p.y, 4)}-${pad(p.m + 1)}-${pad(p.d)}`;
    if (kind === "date") return date;
    const t = /^\d{2}:\d{2}$/.test(p.time) ? p.time + ":00" : p.time;
    return `${date} ${t}${p.tail}`;
  };

  const ok = (p = sel) => onPick(format(p));

  // Six weeks starting on the Sunday on or before the 1st.
  const first = new Date(view.y, view.m, 1);
  const start = new Date(view.y, view.m, 1 - first.getDay());
  const days = Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  const today = new Date();
  const same = (a: Date, y: number, m: number, d: number) => a.getFullYear() === y && a.getMonth() === m && a.getDate() === d;
  const shift = (delta: number) => setView((v) => {
    const dt = new Date(v.y, v.m + delta, 1);
    return { y: dt.getFullYear(), m: dt.getMonth() };
  });
  const pickDay = (dt: Date) => {
    setSel((s) => ({ ...s, y: dt.getFullYear(), m: dt.getMonth(), d: dt.getDate() }));
    if (dt.getMonth() !== view.m) setView({ y: dt.getFullYear(), m: dt.getMonth() });
  };
  const title = first.toLocaleString("en", { month: "long", year: "numeric" });

  return (
    <div
      ref={ref}
      className="date-picker"
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          ok();
        }
      }}
    >
      <div className="dp-head">
        <button className="btn ghost small" onClick={() => shift(-12)} title="Previous year">«</button>
        <button className="btn ghost small" onClick={() => shift(-1)} title="Previous month">‹</button>
        <span className="dp-title">{title}</span>
        <button className="btn ghost small" onClick={() => shift(1)} title="Next month">›</button>
        <button className="btn ghost small" onClick={() => shift(12)} title="Next year">»</button>
      </div>
      <div className="dp-grid">
        {WEEKDAYS.map((w) => (
          <span key={w} className="dp-wd">{w}</span>
        ))}
        {days.map((dt) => (
          <button
            key={dt.toISOString()}
            className={
              "dp-day" +
              (dt.getMonth() !== view.m ? " other" : "") +
              (same(dt, sel.y, sel.m, sel.d) ? " sel" : "") +
              (same(dt, today.getFullYear(), today.getMonth(), today.getDate()) ? " today" : "")
            }
            onClick={() => pickDay(dt)}
            onDoubleClick={() => ok({ ...sel, y: dt.getFullYear(), m: dt.getMonth(), d: dt.getDate() })}
          >
            {dt.getDate()}
          </button>
        ))}
      </div>
      <div className="dp-today">
        <button
          className="btn ghost small"
          onClick={() => {
            const n = nowParts();
            setSel((s) => ({ ...s, y: n.y, m: n.m, d: n.d }));
            setView({ y: n.y, m: n.m });
          }}
        >
          Today: {today.toLocaleDateString("en-GB")}
        </button>
        {kind === "datetime" && (
          <button
            className="btn ghost small"
            onClick={() => {
              const n = nowParts();
              setSel((s) => ({ ...n, tail: s.tail }));
              setView({ y: n.y, m: n.m });
            }}
          >
            Now
          </button>
        )}
      </div>
      {kind === "datetime" && (
        <input
          className="dp-time"
          type="time"
          step={1}
          value={sel.time}
          onChange={(e) => e.target.value && setSel((s) => ({ ...s, time: e.target.value }))}
        />
      )}
      <div className="dp-actions">
        <span className="muted small">{format(sel)}</span>
        <div className="spacer" />
        <button className="btn small primary" onClick={() => ok()} autoFocus>OK</button>
        <button className="btn small" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
