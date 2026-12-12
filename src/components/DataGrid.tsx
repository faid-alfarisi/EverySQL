import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { toCsv } from "../csv";

const ROW_H = 26;
const HEADER_H = 28;
const OVERSCAN = 10;

export interface DataGridProps {
  columns: string[];
  rows: (string | null)[][];
  rowNumberOffset?: number;
  /** When set, cells can be edited; resolve `true` to accept the new value. */
  onCommitEdit?: (row: number, col: number, value: string | null) => Promise<boolean>;
  /** Delete the given rows (indexes into `rows`). */
  onDeleteRows?: (rows: number[]) => void;
  sort?: { column: string; desc: boolean } | null;
  onSort?: (column: string) => void;
  /** Selected row indexes, sorted ascending. */
  onSelectionChange?: (rows: number[]) => void;
  /** Changing this clears the selection (e.g. a new page was loaded). Defaults to `rows`. */
  resetKey?: unknown;
  /** Extra items at the top of a cell's context menu. */
  cellMenuItems?: (row: number, col: number) => MenuItem[];
}

function initialWidths(columns: string[], rows: (string | null)[][]): number[] {
  return columns.map((name, c) => {
    let len = name.length;
    for (let r = 0; r < Math.min(rows.length, 60); r++) {
      const v = rows[r][c];
      len = Math.max(len, v === null ? 4 : Math.min(v.length, 60));
    }
    return Math.max(70, Math.min(380, len * 7.5 + 26));
  });
}

export function DataGrid(props: DataGridProps) {
  const { columns, rows, rowNumberOffset = 0, onCommitEdit, onDeleteRows, sort, onSort } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(400);
  const [widths, setWidths] = useState<number[]>(() => initialWidths(columns, rows));
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null);
  // Multi-row selection, plus the row Shift ranges start from.
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  const cornerRef = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; value: string } | null>(null);
  const menu = useContextMenu();

  const colKey = columns.join("\u0001");
  useEffect(() => {
    setWidths(initialWidths(columns, rows));
    setSel(null);
    setEditing(null);
    // Recompute only when the column set changes, not on every edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colKey]);

  const resetKey = props.resetKey === undefined ? rows : props.resetKey;
  useEffect(() => {
    setPicked(new Set());
    setAnchor(null);
    setSel(null);
  }, [resetKey]);

  // Drop selected indexes that no longer exist.
  useEffect(() => {
    if ([...picked].some((r) => r >= rows.length)) setPicked(new Set([...picked].filter((r) => r < rows.length)));
  }, [rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickedList = useMemo(() => [...picked].sort((a, b) => a - b), [picked]);
  const onSelectionChange = props.onSelectionChange;
  useEffect(() => {
    onSelectionChange?.(pickedList);
  }, [pickedList, onSelectionChange]);

  useEffect(() => {
    if (cornerRef.current) cornerRef.current.indeterminate = picked.size > 0 && picked.size < rows.length;
  }, [picked, rows.length]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const ROWNUM_W = 42 + String(rowNumberOffset + rows.length).length * 7;
  const offsets = useMemo(() => {
    const o = [ROWNUM_W];
    widths.forEach((w) => o.push(o[o.length - 1] + w));
    return o;
  }, [widths, ROWNUM_W]);
  const totalW = offsets[offsets.length - 1];

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);

  const range = (a: number, b: number) => {
    const out: number[] = [];
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i);
    return out;
  };

  /** Click semantics: plain = only this row, Ctrl = toggle, Shift = range from the anchor. */
  const pickRow = (r: number, mods: { ctrl?: boolean; shift?: boolean }) => {
    if (mods.shift && anchor !== null) {
      const span = range(anchor, r);
      setPicked((p) => (mods.ctrl ? new Set([...p, ...span]) : new Set(span)));
      return; // the anchor stays put
    }
    if (mods.ctrl) {
      setPicked((p) => {
        const n = new Set(p);
        if (n.has(r)) n.delete(r);
        else n.add(r);
        return n;
      });
    } else {
      setPicked(new Set([r]));
    }
    setAnchor(r);
  };

  const selectCell = (r: number, c: number, mods: { ctrl?: boolean; shift?: boolean } = {}) => {
    setSel({ r, c });
    pickRow(r, mods);
  };

  const selectAll = () => {
    setPicked(new Set(range(0, rows.length - 1)));
    setAnchor(0);
  };

  const scrollIntoView = (r: number, c: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = r * ROW_H;
    const bodyH = el.clientHeight - HEADER_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + bodyH) el.scrollTop = top + ROW_H - bodyH;
    const left = offsets[c];
    const right = offsets[c + 1];
    if (left - ROWNUM_W < el.scrollLeft) el.scrollLeft = left - ROWNUM_W;
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
  };

  const startEdit = (r: number, c: number) => {
    if (!onCommitEdit) return;
    setEditing({ r, c, value: rows[r][c] ?? "" });
  };

  const commit = async (value: string | null) => {
    if (!editing || !onCommitEdit) return;
    const { r, c } = editing;
    if (value === rows[r][c]) {
      setEditing(null);
      return;
    }
    const ok = await onCommitEdit(r, c, value);
    if (ok) setEditing(null);
    scrollRef.current?.focus();
  };

  const copy = (text: string) => navigator.clipboard.writeText(text).catch(() => {});

  const asTsv = (list: number[]) => list.map((i) => rows[i].map((v) => v ?? "").join("\t")).join("\n");

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      return selectAll();
    }
    if (!sel) return;
    const { r, c } = sel;
    const move = (nr: number, nc: number) => {
      nr = Math.max(0, Math.min(rows.length - 1, nr));
      nc = Math.max(0, Math.min(columns.length - 1, nc));
      // Shift + vertical keys extend the row selection.
      const vertical = nr !== r || e.key.startsWith("Page") || e.key === "ArrowUp" || e.key === "ArrowDown";
      selectCell(nr, nc, { shift: e.shiftKey && vertical && e.key !== "Tab" });
      if (!(e.shiftKey && vertical)) setAnchor(nr);
      scrollIntoView(nr, nc);
      e.preventDefault();
    };
    switch (e.key) {
      case "ArrowDown": return move(r + 1, c);
      case "ArrowUp": return move(r - 1, c);
      case "ArrowLeft": return move(r, c - 1);
      case "ArrowRight": return move(r, c + 1);
      case "Tab": return move(r, c + (e.shiftKey ? -1 : 1));
      case "PageDown": return move(r + Math.floor(viewH / ROW_H), c);
      case "PageUp": return move(r - Math.floor(viewH / ROW_H), c);
      case "Home": return move(e.ctrlKey ? 0 : r, 0);
      case "End": return move(e.ctrlKey ? rows.length - 1 : r, columns.length - 1);
      case "Enter":
      case "F2":
        e.preventDefault();
        return startEdit(r, c);
      case " ":
        e.preventDefault();
        return pickRow(r, { ctrl: true });
      case "Escape":
        return pickRow(r, {});
      case "Delete":
        if (onDeleteRows && (e.shiftKey || mod)) onDeleteRows(pickedList.length ? pickedList : [r]);
        return;
    }
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copy(picked.size > 1 ? asTsv(pickedList) : (rows[r][c] ?? ""));
    }
  };

  const cellMenu = (e: React.MouseEvent, r: number, c: number) => {
    // Right-clicking inside the selection keeps it; outside, it selects that row.
    const target = picked.has(r) ? pickedList : [r];
    setSel({ r, c });
    if (!picked.has(r)) pickRow(r, {});
    const n = target.length;
    const what = n > 1 ? `${n} rows` : "row";
    const extra = props.cellMenuItems?.(r, c) ?? [];
    const items: MenuItem[] = [
      ...extra,
      ...(extra.length ? [{ separator: true }] : []),
      { label: "Copy value", shortcut: n > 1 ? undefined : "Ctrl+C", onClick: () => copy(rows[r][c] ?? "") },
      { label: `Copy ${what} (tab separated)`, shortcut: n > 1 ? "Ctrl+C" : undefined, onClick: () => copy(asTsv(target)) },
      { label: `Copy ${what} as CSV`, onClick: () => copy(toCsv(columns, target.map((i) => rows[i]))) },
      { label: "Copy column name", onClick: () => copy(columns[c]) },
      { separator: true },
      { label: "Select all rows", shortcut: "Ctrl+A", onClick: selectAll },
    ];
    if (onCommitEdit) {
      items.push(
        { separator: true },
        { label: "Edit cell", shortcut: "Enter", onClick: () => startEdit(r, c) },
        { label: "Set to NULL", onClick: () => onCommitEdit(r, c, null) },
        { label: "Set to empty string", onClick: () => onCommitEdit(r, c, "") },
      );
    }
    if (onDeleteRows) {
      items.push({ separator: true }, { label: `Delete ${what}`, danger: true, shortcut: "Shift+Del", onClick: () => onDeleteRows(target) });
    }
    menu.open(e, items);
  };

  const startResize = (e: React.MouseEvent, c: number) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widths[c];
    const onMove = (ev: MouseEvent) => {
      const w = Math.max(40, startW + ev.clientX - startX);
      setWidths((ws) => ws.map((x, i) => (i === c ? w : x)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const visibleRows = [];
  for (let r = first; r < last; r++) {
    const row = rows[r];
    const rowSelected = picked.has(r);
    const isCurrent = sel?.r === r;
    visibleRows.push(
      <div
        key={r}
        className={"grid-row" + (rowSelected ? " selected" : "") + (r % 2 ? " odd" : "")}
        style={{ top: HEADER_H + r * ROW_H, width: totalW }}
      >
        <div
          className={"grid-rownum" + (rowSelected ? " picked" : "")}
          style={{ width: ROWNUM_W }}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault(); // no text selection on Shift-click
            scrollRef.current?.focus();
            // The checkbox column toggles like Ctrl-click; Shift still selects a range.
            pickRow(r, { ctrl: !e.shiftKey || e.ctrlKey || e.metaKey, shift: e.shiftKey });
            if (!sel || sel.r !== r) setSel({ r, c: sel?.c ?? 0 });
          }}
        >
          <input type="checkbox" className="row-check" checked={rowSelected} readOnly tabIndex={-1} />
          <span>{rowNumberOffset + r + 1}</span>
        </div>
        {row.map((v, c) => {
          const isSel = isCurrent && sel?.c === c;
          const isEditing = editing?.r === r && editing.c === c;
          return (
            <div
              key={c}
              className={"grid-cell" + (isSel ? " active" : "") + (v === null ? " null" : "")}
              style={{ left: offsets[c], width: widths[c] }}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                if (e.shiftKey) e.preventDefault(); // no text selection on Shift-click
                selectCell(r, c, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey });
              }}
              onDoubleClick={() => startEdit(r, c)}
              onContextMenu={(e) => cellMenu(e, r, c)}
              title={v !== null && v.length > 40 ? v.slice(0, 2000) : undefined}
            >
              {isEditing ? (
                <input
                  className="cell-editor"
                  autoFocus
                  value={editing.value}
                  onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") commit(editing.value);
                    if (e.key === "Escape") {
                      setEditing(null);
                      scrollRef.current?.focus();
                    }
                  }}
                  onBlur={() => setEditing(null)}
                />
              ) : v === null ? (
                "NULL"
              ) : (
                v.length > 300 ? v.slice(0, 300) + "…" : v
              )}
            </div>
          );
        })}
      </div>,
    );
  }

  return (
    <div
      className="grid"
      ref={scrollRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ height: HEADER_H + rows.length * ROW_H, width: totalW, position: "relative" }}>
        <div className="grid-header" style={{ width: totalW, height: HEADER_H }}>
          <div className="grid-rownum grid-corner" style={{ width: ROWNUM_W }} title={picked.size ? `${picked.size} selected` : "Select all"}>
            <input
              ref={cornerRef}
              type="checkbox"
              className="row-check"
              checked={rows.length > 0 && picked.size === rows.length}
              disabled={!rows.length}
              onChange={() => (picked.size === rows.length ? setPicked(new Set()) : selectAll())}
            />
            {picked.size > 0 && <span className="picked-count">{picked.size}</span>}
          </div>
          {columns.map((name, c) => (
            <div
              key={c}
              className={"grid-hcell" + (onSort ? " sortable" : "")}
              style={{ left: offsets[c], width: widths[c] }}
              onClick={() => onSort?.(name)}
              title={name}
            >
              <span className="hcell-name">{name}</span>
              {sort?.column === name && <span className="sort-arrow">{sort.desc ? "▼" : "▲"}</span>}
              <div className="col-resizer" onMouseDown={(e) => startResize(e, c)} onClick={(e) => e.stopPropagation()} />
            </div>
          ))}
        </div>
        {visibleRows}
        {rows.length === 0 && <div className="grid-empty">No rows</div>}
      </div>
      {menu.element}
    </div>
  );
}
