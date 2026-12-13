import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { toCsv } from "../csv";
import { DatePicker, type DateKind } from "./DatePicker";

const ROW_H = 26;
const HEADER_H = 28;
/** Header height when each column shows its data type on a second line. */
const HEADER_TYPED_H = 44;
const typeWidth = (t: string | null | undefined) => (t ? Math.min(380, t.length * 6.6 + 26) : 0);
const OVERSCAN = 10;

/** An edit value meaning "the column's DEFAULT" (shown as "(Default)"). */
export const DEFAULT_MARK = "\u0000DEFAULT\u0000";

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
  /** Unsaved edits of one row (column index -> value), shown instead of the stored values. */
  pending?: { r: number; values: Record<number, string | null> } | null;
  /** Ctrl+S: save the pending row. */
  onPostPending?: () => void;
  /** Esc: drop the pending row's edits. */
  onCancelPending?: () => void;
  /** Called instead of inline editing for values with line breaks (an input would flatten them). */
  onEditMultiline?: (r: number, c: number) => void;
  /** Changing `n` moves the selection to (r, c). */
  focusCell?: { r: number; c: number; n: number } | null;
  /** Per column: the data type shown under the name (table tabs). */
  columnTypes?: (string | null)[];
  /** Per column: "date" or "datetime" gets a picker button on the selected cell. */
  columnKinds?: (DateKind | null)[];
  /**
   * Values typed or pasted into unsaved new rows, which are the last `newRows.length` of `rows`.
   * Cells not in a row's values show "(Default)".
   */
  newRows?: Record<number, string | null>[];
  /** Whether "Set to DEFAULT" is offered for a row (SQLite can't UPDATE to DEFAULT). */
  canSetDefault?: (row: number) => boolean;
  /** Ctrl+V outside a cell editor, with the clipboard text, at the selected cell. */
  onPaste?: (row: number, col: number, text: string) => void;
  /** ↓ (or Enter) on the last row asks for a new row; `c` is the current column. */
  onAppendRow?: (c: number) => void;
  /** Mouse wheel moves the selected row instead of scrolling (table tabs, like Navicat). */
  wheelMovesRow?: boolean;
  /** The focused cell (row, column index), or null. */
  onActiveCell?: (cell: { r: number; c: number } | null) => void;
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
  const headH = props.columnTypes ? HEADER_TYPED_H : HEADER_H;
  const [widths, setWidths] = useState<number[]>(() =>
    initialWidths(columns, rows).map((w, c) => Math.max(w, typeWidth(props.columnTypes?.[c]))),
  );
  // Types can arrive after the data: widen columns whose type wouldn't fit (user-resized widths stay if wide enough).
  const typesKey = props.columnTypes?.join("\u0001") ?? "";
  useEffect(() => {
    if (props.columnTypes) setWidths((ws) => ws.map((w, c) => Math.max(w, typeWidth(props.columnTypes?.[c]))));
  }, [typesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null);
  // Multi-row selection, plus the row Shift ranges start from.
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  /**
   * A block of cells from (r0, c0) to (r1, c1), picked by dragging, Shift-click or Shift+arrows.
   * Null (or one cell) means just the selected cell.
   */
  const [block, setBlock] = useState<{ r0: number; c0: number; r1: number; c1: number } | null>(null);
  const blockRef = useRef(block);
  blockRef.current = block;
  /** The mouse press on a cell: a quick click edits, a held click or drag only selects. */
  const press = useRef<{ r: number; c: number; t: number; moved: boolean } | null>(null);
  const cornerRef = useRef<HTMLInputElement>(null);
  /** "overwrite" (started by typing): arrows move between cells. "caret": arrows move the caret. */
  const [editing, setEditing] = useState<{ r: number; c: number; value: string; mode: "caret" | "overwrite" } | null>(null);
  /** Set once an inline edit is committed or cancelled, so the input's blur doesn't commit it again. */
  const editDone = useRef(false);
  const pending = props.pending ?? null;
  const newRows = props.newRows ?? [];
  const newStart = rows.length - newRows.length;
  const isNew = (r: number) => newRows.length > 0 && r >= newStart;
  /** Values typed into a new row, or null for an existing row. */
  const newVals = (r: number) => (isNew(r) ? newRows[r - newStart] : null);
  const val = (r: number, c: number) => {
    const v = pending && pending.r === r && c in pending.values ? pending.values[c] : rows[r][c];
    return v === DEFAULT_MARK ? null : v;
  };
  /** Shows "(Default)": a new row's untouched cell, or a cell set to DEFAULT. */
  const isDefault = (r: number, c: number) => {
    const nv = newVals(r);
    if (nv) return !(c in nv);
    return !!pending && pending.r === r && pending.values[c] === DEFAULT_MARK;
  };
  const isDirty = (r: number, c: number) => {
    const nv = newVals(r);
    if (nv) return c in nv;
    return !!pending && pending.r === r && c in pending.values && pending.values[c] !== rows[r][c];
  };
  /** A new row nothing was typed into yet: it won't be saved, so its cells show "(N/A)". */
  const isBlankNew = (r: number) => {
    const nv = newVals(r);
    return !!nv && Object.keys(nv).length === 0;
  };
  /** Unsaved: an edited row, or a new row with anything typed in. */
  const isUnsaved = (r: number) => {
    const nv = newVals(r);
    if (nv) return Object.keys(nv).length > 0;
    return !!pending && pending.r === r && Object.keys(pending.values).some((c) => isDirty(r, +c));
  };
  const menu = useContextMenu();
  /** `from`: the value the picker starts at (the editor's text when opened while editing). */
  const [picker, setPicker] = useState<{ r: number; c: number; anchor: DOMRect; from: string | null } | null>(null);

  const colKey = columns.join("\u0001");
  useEffect(() => {
    setWidths(initialWidths(columns, rows).map((w, c) => Math.max(w, typeWidth(props.columnTypes?.[c]))));
    setSel(null);
    setBlock(null);
    setEditing(null);
    // Recompute only when the column set changes, not on every edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colKey]);

  const resetKey = props.resetKey === undefined ? rows : props.resetKey;
  useEffect(() => {
    setPicked(new Set());
    setAnchor(null);
    setSel(null);
    setBlock(null);
  }, [resetKey]);

  // Drop selected indexes that no longer exist.
  useEffect(() => {
    if ([...picked].some((r) => r >= rows.length)) setPicked(new Set([...picked].filter((r) => r < rows.length)));
  }, [rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const focusCell = props.focusCell;
  useEffect(() => {
    if (!focusCell || focusCell.r >= rows.length) return;
    const c = Math.min(focusCell.c, columns.length - 1);
    setSel({ r: focusCell.r, c });
    setBlock(null);
    setPicked(new Set([focusCell.r]));
    setAnchor(focusCell.r);
    scrollRef.current?.focus();
    scrollIntoView(focusCell.r, c);
  }, [focusCell?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  const onActiveCell = props.onActiveCell;
  useEffect(() => {
    onActiveCell?.(sel);
  }, [sel, onActiveCell]);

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

  /** Nothing selected: no current cell, no block, no ticked rows (so the wheel scrolls again). */
  const clearSelection = () => {
    setSel(null);
    setBlock(null);
    blockRef.current = null;
    setPicked(new Set());
    setAnchor(null);
  };

  const selectCell = (r: number, c: number, mods: { ctrl?: boolean; shift?: boolean } = {}) => {
    freeWheel.current = false;
    setSel({ r, c });
    setBlock(null);
    pickRow(r, mods);
  };

  /** Stretches the block from its start (or the selected cell) to (r, c), picking its rows. */
  const extendBlock = (r: number, c: number) => {
    const b = blockRef.current;
    const r0 = b ? b.r0 : (sel?.r ?? r);
    const c0 = b ? b.c0 : (sel?.c ?? c);
    const nb = { r0, c0, r1: r, c1: c };
    blockRef.current = nb;
    setBlock(nb);
    setPicked(new Set(range(r0, r)));
  };
  const inBlock = (r: number, c: number) =>
    !!block &&
    r >= Math.min(block.r0, block.r1) && r <= Math.max(block.r0, block.r1) &&
    c >= Math.min(block.c0, block.c1) && c <= Math.max(block.c0, block.c1);
  const blockSize = block ? (Math.abs(block.r1 - block.r0) + 1) * (Math.abs(block.c1 - block.c0) + 1) : 0;
  /** The block's values as tab-separated lines. */
  const blockTsv = () => {
    if (!block) return "";
    const rs = range(block.r0, block.r1);
    const cs = range(block.c0, block.c1);
    return rs.map((r) => cs.map((c) => val(r, c) ?? "").join("\t")).join("\n");
  };

  /** While a press is held: dragging over cells stretches the block; near an edge, scroll. */
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const p = press.current;
      const el = scrollRef.current;
      if (!p || !el || !(e.buttons & 1)) return;
      const box = el.getBoundingClientRect();
      if (e.clientY > box.bottom - 12) el.scrollTop += ROW_H;
      else if (e.clientY < box.top + headH + 4) el.scrollTop -= ROW_H;
      if (e.clientX > box.right - 12) el.scrollLeft += 30;
      else if (e.clientX < box.left + 12) el.scrollLeft -= 30;
      const x = Math.min(Math.max(e.clientX, box.left + 1), box.right - 2);
      const y = Math.min(Math.max(e.clientY, box.top + headH + 1), box.bottom - 2);
      const hit = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-cell]");
      if (!hit || !el.contains(hit)) return;
      const [r, c] = hit.dataset.cell!.split(":").map(Number);
      if (!p.moved && r === p.r && c === p.c) return;
      p.moved = true;
      const b = blockRef.current;
      if (!b || b.r1 !== r || b.c1 !== c) {
        const nb = { r0: p.r, c0: p.c, r1: r, c1: c };
        blockRef.current = nb;
        setBlock(nb);
        setPicked(new Set(range(p.r, r)));
      }
    };
    const onUp = () => {
      const p = press.current;
      press.current = null;
      if (!p || p.moved) return;
      // A quick click edits (like Navicat); holding the button first only selects.
      if (Date.now() - p.t < 350) clickEditRef.current(p.r, p.c);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [headH]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectAll = () => {
    setPicked(new Set(range(0, rows.length - 1)));
    setAnchor(0);
  };

  const scrollIntoView = (r: number, c: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = r * ROW_H;
    const bodyH = el.clientHeight - headH;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + bodyH) el.scrollTop = top + ROW_H - bodyH;
    const left = offsets[c];
    const right = offsets[c + 1];
    if (left - ROWNUM_W < el.scrollLeft) el.scrollLeft = left - ROWNUM_W;
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
  };

  /** `inline`: edit multi-line values in the cell too (a click), instead of the cell editor panel (Enter). */
  const startEdit = (r: number, c: number, initial?: string, inline = false) => {
    if (!onCommitEdit) return;
    const current = val(r, c);
    if (!inline && initial === undefined && current !== null && current.includes("\n") && props.onEditMultiline) return props.onEditMultiline(r, c);
    editDone.current = false;
    setEditing({ r, c, value: initial ?? current ?? "", mode: initial === undefined ? "caret" : "overwrite" });
  };

  /** A click edits in the cell, multi-line values included. */
  const clickEditRef = useRef((_r: number, _c: number) => {});
  clickEditRef.current = (r: number, c: number) => startEdit(r, c, undefined, true);

  /** Ends inline editing, handing the value over when it changed. */
  const commit = async (value: string) => {
    if (!editing || !onCommitEdit || editDone.current) return;
    editDone.current = true;
    const { r, c } = editing;
    setEditing(null);
    scrollRef.current?.focus();
    if (value !== (val(r, c) ?? "") || (val(r, c) === null && value !== "")) await onCommitEdit(r, c, value);
  };

  /** ↓ on the last row adds a new row (the wheel never does). */
  const canAppend = (r: number) => !!props.onAppendRow && r === rows.length - 1;

  /** Commits the inline edit, then moves like the grid's own arrow keys. */
  const commitAndMove = (value: string, dr: number, dc: number) => {
    if (!editing) return;
    const { r, c } = editing;
    commit(value);
    if (dr > 0 && canAppend(r)) return props.onAppendRow!(c + dc);
    const nr = Math.max(0, Math.min(rows.length - 1, r + dr));
    const nc = Math.max(0, Math.min(columns.length - 1, c + dc));
    if (nr !== r || nc !== c) {
      selectCell(nr, nc);
      scrollIntoView(nr, nc);
    }
  };

  const copy = (text: string) => navigator.clipboard.writeText(text).catch(() => {});

  const asTsv = (list: number[]) => list.map((i) => rows[i].map((_, c) => val(i, c) ?? "").join("\t")).join("\n");

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      return selectAll();
    }
    if (mod && e.key.toLowerCase() === "s" && props.onPostPending) {
      e.preventDefault();
      return props.onPostPending();
    }
    if (!sel) return;
    const { r, c } = sel;
    const move = (nr: number, nc: number) => {
      nr = Math.max(0, Math.min(rows.length - 1, nr));
      nc = Math.max(0, Math.min(columns.length - 1, nc));
      if (e.shiftKey && e.key !== "Tab") {
        // Shift + arrows stretch the block of cells; the selected cell stays where it started.
        const b = blockRef.current;
        const er = b ? b.r1 : r;
        const ec = b ? b.c1 : c;
        const tr = Math.max(0, Math.min(rows.length - 1, er + (nr - r)));
        const tc = Math.max(0, Math.min(columns.length - 1, ec + (nc - c)));
        extendBlock(tr, tc);
        scrollIntoView(tr, tc);
        e.preventDefault();
        return;
      }
      selectCell(nr, nc);
      setAnchor(nr);
      scrollIntoView(nr, nc);
      e.preventDefault();
    };
    switch (e.key) {
      case "F4":
        e.preventDefault();
        return openPicker(r, c);
      case "ArrowDown":
        if (e.altKey && kindOf(c)) {
          e.preventDefault();
          return openPicker(r, c);
        }
        if (canAppend(r) && !e.shiftKey) {
          e.preventDefault();
          return props.onAppendRow!(c);
        }
        return move(r + 1, c);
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
        if ((pending || newRows.length) && props.onCancelPending) return props.onCancelPending();
        return clearSelection();
      case "Backspace":
        e.preventDefault();
        return startEdit(r, c, "");
      case "Delete":
        if (onDeleteRows && (e.shiftKey || mod)) onDeleteRows(pickedList.length ? pickedList : [r]);
        return;
    }
    if (mod && e.key.toLowerCase() === "v" && props.onPaste && onCommitEdit) {
      // A real Ctrl+V is left to the browser, whose paste event (below) carries the text.
      // The Edit menu's Paste sends a synthetic one, so read the clipboard for it.
      if (e.nativeEvent.isTrusted) return;
      e.preventDefault();
      navigator.clipboard.readText().then((t) => t && props.onPaste!(r, c, t)).catch(() => {});
      return;
    }
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copy(blockSize > 1 ? blockTsv() : picked.size > 1 ? asTsv(pickedList) : (val(r, c) ?? ""));
      return;
    }
    // Typing starts editing and replaces the value, like a spreadsheet.
    if (e.key.length === 1 && !mod && !e.altKey && onCommitEdit) {
      e.preventDefault();
      startEdit(r, c, e.key);
    }
  };

  // Mouse wheel moves the current row (like Navicat) once a cell is selected.
  const wheelAcc = useRef(0);
  /** Set by a click on the scrollbar or empty space; picking a cell again clears it. */
  const freeWheel = useRef(false);
  const wheelRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelRef.current = (e: WheelEvent) => {
    if (picker || !props.wheelMovesRow || !sel || e.shiftKey || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (!editing) {
      // The wheel scrolls instead (keeping the selection) when several rows or
      // cells are selected, after a click on the scrollbar or empty space, or
      // once the selected row is out of view.
      if (picked.size > 1 || blockSize > 1 || freeWheel.current) return;
      const rowTop = headH + sel.r * ROW_H;
      if (rowTop + ROW_H <= scrollTop + headH || rowTop >= scrollTop + viewH) return;
    }
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 300 : e.deltaY;
    let steps: number;
    if (Math.abs(dy) >= 50) {
      // A mouse wheel notch (about 100px, more with display scaling): one row each.
      wheelAcc.current = 0;
      steps = Math.sign(dy) * Math.max(1, Math.floor(Math.abs(dy) / 100));
    } else {
      // Touchpads send many small deltas: add them up. A direction change starts over.
      if (Math.sign(dy) !== Math.sign(wheelAcc.current)) wheelAcc.current = 0;
      wheelAcc.current += dy;
      steps = Math.trunc(wheelAcc.current / 50);
      if (!steps) return;
      wheelAcc.current -= steps * 50;
    }
    const base = editing ? editing.r : sel.r;
    const nr = Math.max(0, Math.min(rows.length - 1, base + steps));
    if (editing) {
      const input = scrollRef.current?.querySelector<HTMLInputElement>("input.cell-editor");
      commit(input?.value ?? editing.value);
    }
    if (nr === sel.r) return;
    selectCell(nr, sel.c);
    scrollIntoView(nr, sel.c);
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const h = (e: WheelEvent) => wheelRef.current(e);
    el.addEventListener("wheel", h, { passive: false });
    return () => el.removeEventListener("wheel", h);
  }, []);

  const kindOf = (c: number) => (onCommitEdit ? (props.columnKinds?.[c] ?? null) : null);

  const openPicker = (r: number, c: number) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-cell="${r}:${c}"]`);
    if (!el || !kindOf(c)) return;
    let from = val(r, c);
    if (editing && editing.r === r && editing.c === c) {
      // Keep what was typed: it becomes the cell's edit and the picker's starting point.
      const typed = el.querySelector<HTMLInputElement>("input.cell-editor")?.value ?? editing.value;
      commit(typed);
      from = typed === "" && from === null ? null : typed;
    }
    setPicker({ r, c, anchor: el.getBoundingClientRect(), from });
  };

  const onEditorKey = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (!editing) return;
    e.stopPropagation();
    const input = e.currentTarget;
    const v = input.value;
    const multi = input instanceof HTMLTextAreaElement;
    const caret = input.selectionStart ?? 0;
    const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
    const atEnd = input.selectionStart === v.length && input.selectionEnd === v.length;
    const overwrite = editing.mode === "overwrite";
    const stop = () => e.preventDefault();
    if (kindOf(editing.c) && (e.key === "F4" || (e.altKey && e.key === "ArrowDown"))) {
      stop();
      return openPicker(editing.r, editing.c);
    }
    if (multi && e.key === "Enter" && (e.ctrlKey || e.altKey)) {
      // Ctrl+Enter / Alt+Enter: a new line; plain Enter still saves and moves on.
      stop();
      input.setRangeText("\n", input.selectionStart ?? v.length, input.selectionEnd ?? v.length, "end");
      setEditing({ ...editing, value: input.value });
      return;
    }
    // In a multi-line value, ↑/↓ move between its lines until the first/last line.
    if (multi && e.key === "ArrowUp" && v.lastIndexOf("\n", caret - 1) >= 0) return;
    if (multi && e.key === "ArrowDown" && v.indexOf("\n", caret) >= 0) return;
    switch (e.key) {
      case "Enter":
        stop();
        return commitAndMove(v, e.shiftKey ? -1 : 1, 0);
      case "Escape":
        stop();
        editDone.current = true;
        setEditing(null);
        return scrollRef.current?.focus();
      case "Tab":
        stop();
        return commitAndMove(v, 0, e.shiftKey ? -1 : 1);
      case "ArrowUp":
        stop();
        return commitAndMove(v, -1, 0);
      case "ArrowDown":
        stop();
        return commitAndMove(v, 1, 0);
      case "ArrowLeft":
        if (overwrite || atStart) {
          stop();
          return commitAndMove(v, 0, -1);
        }
        return;
      case "ArrowRight":
        if (overwrite || atEnd) {
          stop();
          return commitAndMove(v, 0, 1);
        }
        return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      stop();
      commit(v).then(() => props.onPostPending?.());
    }
  };

  const cellMenu = (e: React.MouseEvent, r: number, c: number) => {
    // Right-clicking inside the selection keeps it; outside, it selects that row.
    const target = picked.has(r) ? pickedList : [r];
    const keepBlock = blockSize > 1 && inBlock(r, c);
    if (!keepBlock) {
      setSel({ r, c });
      setBlock(null);
    }
    if (!picked.has(r)) pickRow(r, {});
    const n = target.length;
    const what = n > 1 ? `${n} rows` : "row";
    const extra = props.cellMenuItems?.(r, c) ?? [];
    const items: MenuItem[] = [
      ...extra,
      ...(extra.length ? [{ separator: true }] : []),
      ...(keepBlock ? [{ label: `Copy selected cells (${blockSize})`, shortcut: "Ctrl+C", onClick: () => copy(blockTsv()) }] : []),
      { label: "Copy value", shortcut: n > 1 || keepBlock ? undefined : "Ctrl+C", onClick: () => copy(val(r, c) ?? "") },
      { label: `Copy ${what} (tab separated)`, shortcut: n > 1 && !keepBlock ? "Ctrl+C" : undefined, onClick: () => copy(asTsv(target)) },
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
        ...(props.canSetDefault?.(r) ?? true ? [{ label: "Set to DEFAULT", onClick: () => onCommitEdit(r, c, DEFAULT_MARK) }] : []),
      );
      if (props.onPaste) {
        items.push({
          label: "Paste",
          shortcut: "Ctrl+V",
          onClick: () => navigator.clipboard.readText().then((t) => t && props.onPaste!(r, c, t)).catch(() => {}),
        });
      }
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
        className={"grid-row" + (rowSelected ? " selected" : "") + (r % 2 ? " odd" : "") + (isNew(r) ? " new-row" : "") + (isUnsaved(r) ? " unsaved" : "")}
        style={{ top: headH + r * ROW_H, width: totalW }}
      >
        <div
          className={"grid-rownum" + (rowSelected ? " picked" : "") + (isUnsaved(r) ? " pending" : "")}
          style={{ width: ROWNUM_W }}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault(); // no text selection on Shift-click
            scrollRef.current?.focus();
            freeWheel.current = false;
            // Unticking a row leaves it: unticking the last one clears the selection.
            if (!e.shiftKey && picked.has(r)) {
              if (picked.size === 1) return clearSelection();
              pickRow(r, { ctrl: true });
              if (sel?.r === r) setSel(null);
              setBlock(null);
              return;
            }
            // The checkbox column toggles like Ctrl-click; Shift still selects a range.
            pickRow(r, { ctrl: !e.shiftKey || e.ctrlKey || e.metaKey, shift: e.shiftKey });
            if (!sel || sel.r !== r) setSel({ r, c: sel?.c ?? 0 });
          }}
        >
          <input type="checkbox" className="row-check" checked={rowSelected} readOnly tabIndex={-1} />
          <span>{isNew(r) ? "new" : rowNumberOffset + r + 1}</span>
        </div>
        {row.map((_, c) => {
          const v = val(r, c);
          const isSel = isCurrent && sel?.c === c;
          const isEditing = editing?.r === r && editing.c === c;
          return (
            <div
              key={c}
              className={
                "grid-cell" +
                (isSel ? " active" : "") +
                (blockSize > 1 && inBlock(r, c) ? " in-block" : "") +
                (v === null ? " null" : "") +
                (isDirty(r, c) ? " dirty" : "") +
                (isSel && kindOf(c) ? " has-pick" : "")
              }
              style={{ left: offsets[c], width: widths[c] }}
              onMouseDown={(e) => {
                if (e.button !== 0 || isEditing) return;
                e.preventDefault(); // the grid draws its own selection, not the browser's text highlight
                scrollRef.current?.focus();
                if (e.shiftKey) {
                  extendBlock(r, c);
                  return;
                }
                selectCell(r, c, { ctrl: e.ctrlKey || e.metaKey });
                // A plain press becomes an edit (quick click) or a block of cells (drag).
                press.current = e.ctrlKey || e.metaKey || e.detail > 1 ? null : { r, c, t: Date.now(), moved: false };
              }}
              data-cell={`${r}:${c}`}
              onDoubleClick={() => startEdit(r, c)}
              onContextMenu={(e) => cellMenu(e, r, c)}
              title={v !== null && v.length > 40 ? v.slice(0, 2000) : undefined}
            >
              {isEditing ? (
                editing.value.includes("\n") ? (
                  <textarea
                    className="cell-editor multi"
                    autoFocus
                    rows={1}
                    value={editing.value}
                    onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                    onKeyDown={onEditorKey}
                    onFocus={(e) => e.currentTarget.setSelectionRange(editing.value.length, editing.value.length)}
                    onBlur={(e) => commit(e.currentTarget.value)}
                  />
                ) : (
                  <input
                    className="cell-editor"
                    autoFocus
                    value={editing.value}
                    onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                    onKeyDown={onEditorKey}
                    onFocus={(e) => editing.mode === "overwrite" && e.currentTarget.setSelectionRange(editing.value.length, editing.value.length)}
                    onBlur={(e) => commit(e.currentTarget.value)}
                  />
                )
              ) : null}
              {isSel && kindOf(c) && (
                <button
                  className="cell-pick"
                  title={kindOf(c) === "date" ? "Pick a date (F4)" : "Pick a date and time (F4)"}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault(); // keep the editor focused until the picker takes over
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={() => openPicker(r, c)}
                >
                  …
                </button>
              )}
              {isEditing ? null : isDefault(r, c) ? (
                <span className="default-val">{isBlankNew(r) ? "(N/A)" : "(Default)"}</span>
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
      onPaste={(e) => {
        if (editing || !sel || !props.onPaste || !onCommitEdit) return;
        const t = e.clipboardData.getData("text/plain");
        e.preventDefault();
        if (t) props.onPaste(sel.r, sel.c, t);
      }}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      onMouseDown={(e) => {
        // A click on the scrollbar or the empty space beside or below the rows
        // keeps the selection but lets the wheel scroll.
        const el = e.currentTarget;
        if (e.target === el || e.target === el.firstElementChild) freeWheel.current = true;
      }}
    >
      <div style={{ height: headH + rows.length * ROW_H, width: totalW, position: "relative" }}>
        <div className={"grid-header" + (props.columnTypes ? " typed" : "")} style={{ width: totalW, height: headH }}>
          <div className="grid-rownum grid-corner" style={{ width: ROWNUM_W }} title={picked.size ? `${picked.size} selected` : "Select all"}>
            <input
              ref={cornerRef}
              type="checkbox"
              className="row-check"
              checked={rows.length > 0 && picked.size === rows.length}
              disabled={!rows.length}
              onChange={() => (picked.size ? clearSelection() : selectAll())}
            />
            {picked.size > 0 && <span className="picked-count">{picked.size}</span>}
          </div>
          {columns.map((name, c) => (
            <div
              key={c}
              className={"grid-hcell" + (onSort ? " sortable" : "")}
              style={{ left: offsets[c], width: widths[c] }}
              onClick={() => onSort?.(name)}
              title={props.columnTypes?.[c] ? `${name}\n${props.columnTypes[c]}` : name}
            >
              {props.columnTypes ? (
                <span className="hcell-stack">
                  <span className="hcell-name">{name}</span>
                  <span className="hcell-type">{props.columnTypes[c] ?? ""}</span>
                </span>
              ) : (
                <span className="hcell-name">{name}</span>
              )}
              {sort?.column === name && <span className="sort-arrow">{sort.desc ? "▼" : "▲"}</span>}
              <div className="col-resizer" onMouseDown={(e) => startResize(e, c)} onClick={(e) => e.stopPropagation()} />
            </div>
          ))}
        </div>
        {visibleRows}
        {rows.length === 0 && <div className="grid-empty">No rows</div>}
      </div>
      {menu.element}
      {picker && (
        <DatePicker
          kind={kindOf(picker.c) ?? "datetime"}
          value={picker.from}
          anchor={picker.anchor}
          onClose={() => {
            setPicker(null);
            scrollRef.current?.focus();
          }}
          onPick={(v) => {
            const { r, c } = picker;
            setPicker(null);
            scrollRef.current?.focus();
            if (v !== picker.from) onCommitEdit?.(r, c, v);
          }}
        />
      )}
    </div>
  );
}
