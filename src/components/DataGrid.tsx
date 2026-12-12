import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { toCsv } from "../csv";

const ROW_H = 26;
const HEADER_H = 28;
const ROWNUM_W = 52;
const OVERSCAN = 10;

export interface DataGridProps {
  columns: string[];
  rows: (string | null)[][];
  rowNumberOffset?: number;
  /** When set, cells can be edited; resolve `true` to accept the new value. */
  onCommitEdit?: (row: number, col: number, value: string | null) => Promise<boolean>;
  onDeleteRow?: (row: number) => void;
  sort?: { column: string; desc: boolean } | null;
  onSort?: (column: string) => void;
  selectedRow?: number | null;
  onSelectRow?: (row: number | null) => void;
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
  const { columns, rows, rowNumberOffset = 0, onCommitEdit, onDeleteRow, sort, onSort } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(400);
  const [widths, setWidths] = useState<number[]>(() => initialWidths(columns, rows));
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null);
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

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const offsets = useMemo(() => {
    const o = [ROWNUM_W];
    widths.forEach((w) => o.push(o[o.length - 1] + w));
    return o;
  }, [widths]);
  const totalW = offsets[offsets.length - 1];

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);

  const selectCell = (r: number, c: number) => {
    setSel({ r, c });
    props.onSelectRow?.(r);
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

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing || !sel) return;
    const { r, c } = sel;
    const move = (nr: number, nc: number) => {
      nr = Math.max(0, Math.min(rows.length - 1, nr));
      nc = Math.max(0, Math.min(columns.length - 1, nc));
      selectCell(nr, nc);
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
      case "Delete":
        if (onDeleteRow && e.shiftKey) onDeleteRow(r);
        return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copy(rows[r][c] ?? "");
    }
  };

  const cellMenu = (e: React.MouseEvent, r: number, c: number) => {
    selectCell(r, c);
    const extra = props.cellMenuItems?.(r, c) ?? [];
    const items: MenuItem[] = [
      ...extra,
      ...(extra.length ? [{ separator: true }] : []),
      { label: "Copy value", shortcut: "Ctrl+C", onClick: () => copy(rows[r][c] ?? "") },
      { label: "Copy row (tab separated)", onClick: () => copy(rows[r].map((v) => v ?? "").join("\t")) },
      { label: "Copy row as CSV", onClick: () => copy(toCsv(columns, [rows[r]])) },
      { label: "Copy column name", onClick: () => copy(columns[c]) },
    ];
    if (onCommitEdit) {
      items.push(
        { separator: true },
        { label: "Edit cell", shortcut: "Enter", onClick: () => startEdit(r, c) },
        { label: "Set to NULL", onClick: () => onCommitEdit(r, c, null) },
        { label: "Set to empty string", onClick: () => onCommitEdit(r, c, "") },
      );
    }
    if (onDeleteRow) {
      items.push({ separator: true }, { label: "Delete row", danger: true, shortcut: "Shift+Del", onClick: () => onDeleteRow(r) });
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
    const rowSelected = sel?.r === r;
    visibleRows.push(
      <div
        key={r}
        className={"grid-row" + (rowSelected ? " selected" : "") + (r % 2 ? " odd" : "")}
        style={{ top: HEADER_H + r * ROW_H, width: totalW }}
      >
        <div className="grid-rownum" style={{ width: ROWNUM_W }}>
          {rowNumberOffset + r + 1}
        </div>
        {row.map((v, c) => {
          const isSel = rowSelected && sel?.c === c;
          const isEditing = editing?.r === r && editing.c === c;
          return (
            <div
              key={c}
              className={"grid-cell" + (isSel ? " active" : "") + (v === null ? " null" : "")}
              style={{ left: offsets[c], width: widths[c] }}
              onMouseDown={() => selectCell(r, c)}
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
          <div className="grid-rownum grid-corner" style={{ width: ROWNUM_W }} />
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
