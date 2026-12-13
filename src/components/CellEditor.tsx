import { useSettings } from "../settings";
import { useEffect, useMemo, useRef, useState } from "react";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { useDarkMode } from "../theme";

export interface CellRef {
  column: string;
  /** Shown in the header, e.g. "row 24". */
  label: string;
  /** The value as currently edited (pending edit or stored value). */
  value: string | null;
  /** This cell has an unsaved edit. */
  dirty: boolean;
}

interface Props {
  cell: CellRef | null;
  /** Unsaved edits anywhere in the current row. */
  rowDirty: boolean;
  /** Read-only when missing (views, tables without a primary key). */
  onChange?: (value: string | null) => void;
  onSave: () => void;
  onDiscard: () => void;
  open: boolean;
  onToggle: () => void;
  /** Changing this focuses the editor (opening it first). */
  focusKey: number;
}

const H_KEY = "everysql.cellEditorH";

export function CellEditor({ cell, rowDirty, onChange, onSave, onDiscard, open, onToggle, focusKey }: Props) {
  const dark = useDarkMode();
  const { editorFontSize } = useSettings();
  const cm = useRef<ReactCodeMirrorRef>(null);
  const [height, setHeight] = useState(() => Number(localStorage.getItem(H_KEY)) || 220);
  const [wrap, setWrap] = useState(true);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const discardRef = useRef(onDiscard);
  discardRef.current = onDiscard;

  useEffect(() => {
    if (focusKey) setTimeout(() => cm.current?.view?.focus(), 0);
  }, [focusKey]);

  const extensions = useMemo(
    () => [
      ...(wrap ? [EditorView.lineWrapping] : []),
      Prec.highest(
        keymap.of([
          { key: "Mod-s", run: () => (saveRef.current(), true) },
          { key: "Mod-Enter", run: () => (saveRef.current(), true) },
          { key: "Escape", run: () => (discardRef.current(), true) },
        ]),
      ),
    ],
    [wrap],
  );

  const shown = cell?.value ?? null;
  const json = useMemo(() => {
    const v = (shown ?? "").trim();
    if (!/^[[{]/.test(v)) return null;
    try {
      return JSON.stringify(JSON.parse(v), null, 2);
    } catch {
      return null;
    }
  }, [shown]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const onMove = (ev: MouseEvent) => setHeight(Math.max(90, Math.min(window.innerHeight - 220, startH + startY - ev.clientY)));
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setHeight((h) => (localStorage.setItem(H_KEY, String(h)), h));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const readOnly = !onChange || !cell;
  const isNull = cell !== null && shown === null;
  const lines = shown ? shown.split("\n").length : 0;

  return (
    <div className={"cell-editor-panel" + (open ? "" : " collapsed")} style={open ? { height } : undefined}>
      {open && <div className="hsplitter" onMouseDown={startResize} title="Drag to resize" />}
      <div className="cell-editor-head" onDoubleClick={onToggle}>
        <button className="btn ghost small" onClick={onToggle} title={open ? "Minimize" : "Show the cell editor"}>
          {open ? "▾" : "▸"}
        </button>
        <b>Cell editor</b>
        {cell ? <span className="muted small ellipsis">{cell.column} · {cell.label}</span> : <span className="muted small">Select a cell</span>}
        {cell?.dirty && <span className="pill">edited</span>}
        <div className="spacer" />
        {open && cell && (
          <>
            <span className="muted small">{isNull ? "NULL" : `${(shown ?? "").length.toLocaleString()} chars · ${lines} line${lines === 1 ? "" : "s"}`}</span>
            <label className="check small">
              <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} /> Wrap
            </label>
            {json && json !== shown && !readOnly && (
              <button className="btn small" onClick={() => onChange!(json)} title="Pretty-print the JSON">{"{ }"} Format</button>
            )}
            {!readOnly && (
              <button className="btn small" onClick={() => onChange!(null)} disabled={isNull}>Set NULL</button>
            )}
          </>
        )}
        {!readOnly && (
          <>
            <button className="btn small" onClick={onDiscard} disabled={!rowDirty} title="Discard this row's edits (Esc)">Discard</button>
            <button className="btn small primary" onClick={onSave} disabled={!rowDirty} title="Save this row (Ctrl+S). Moving to another row saves too.">Save row</button>
          </>
        )}
      </div>
      {open && (
        <div className="cell-editor-body">
          {cell ? (
            <>
              <CodeMirror
                ref={cm}
                style={{ fontSize: editorFontSize, height: "100%" }}
                value={shown ?? ""}
                onChange={(v) => onChange?.(v)}
                readOnly={readOnly}
                editable={!readOnly}
                height="100%"
                theme={dark ? "dark" : "light"}
                extensions={extensions}
                placeholder={isNull ? "NULL — type to set a value" : ""}
                basicSetup={{ foldGutter: false, highlightActiveLine: !readOnly, autocompletion: false }}
              />
              {readOnly && <div className="cell-editor-ro muted small">read-only</div>}
            </>
          ) : (
            <div className="results-placeholder muted">Click a cell to see its full value here.</div>
          )}
        </div>
      )}
    </div>
  );
}
