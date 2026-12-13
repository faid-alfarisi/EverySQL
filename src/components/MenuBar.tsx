import { useEffect, useRef, useState } from "react";

export interface MenuEntry {
  label?: string;
  shortcut?: string;
  /** Leave out to show the item greyed out. */
  run?: () => void;
  checked?: boolean;
  separator?: boolean;
}

export interface TopMenu {
  title: string;
  /** Built when the menu opens, so enabled states are current. */
  items: () => MenuEntry[];
}

/**
 * A classic File / Edit / ... menu bar. Clicking it never takes focus away
 * from the grid or editor, so Edit commands act on what you were working in.
 * Alt+<first letter> opens a menu; arrows, Enter and Esc work inside.
 */
export function MenuBar({ menus }: { menus: TopMenu[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const [items, setItems] = useState<MenuEntry[]>([]);
  const [hi, setHi] = useState(-1);
  const barRef = useRef<HTMLDivElement>(null);

  const show = (i: number | null, highlightFirst = false) => {
    setOpen(i);
    const list = i === null ? [] : menus[i].items();
    setItems(list);
    setHi(highlightFirst ? list.findIndex((x) => !x.separator && x.run) : -1);
  };

  const choose = (item: MenuEntry) => {
    if (!item.run) return;
    show(null);
    item.run();
  };

  // Alt+letter opens a menu; while open, the keyboard drives it.
  const state = useRef({ open, items, hi });
  state.current = { open, items, hi };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { open, items, hi } = state.current;
      if (open === null) {
        if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.length === 1) {
          const i = menus.findIndex((m) => m.title[0].toLowerCase() === e.key.toLowerCase());
          if (i >= 0) {
            e.preventDefault();
            show(i, true);
          }
        }
        return;
      }
      const step = (from: number, d: number) => {
        for (let k = 1; k <= items.length; k++) {
          const j = (from + d * k + items.length * 2) % items.length;
          if (!items[j].separator && items[j].run) return j;
        }
        return from;
      };
      const handled = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (e.key === "Escape") return handled(), show(null);
      if (e.key === "ArrowDown") return handled(), setHi(step(hi < 0 ? -1 : hi, 1));
      if (e.key === "ArrowUp") return handled(), setHi(step(hi < 0 ? 0 : hi, -1));
      if (e.key === "ArrowRight") return handled(), show((open + 1) % menus.length, true);
      if (e.key === "ArrowLeft") return handled(), show((open - 1 + menus.length) % menus.length, true);
      if (e.key === "Enter" && hi >= 0) return handled(), choose(items[hi]);
      if (e.key === "Alt") return handled(), show(null);
    };
    const onDown = (e: MouseEvent) => {
      if (state.current.open !== null && !barRef.current?.contains(e.target as Node)) show(null);
    };
    const onBlur = () => show(null);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [menus]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="menubar" ref={barRef} role="menubar" onMouseDown={(e) => e.preventDefault()}>
      {menus.map((m, i) => (
        <div key={m.title} className="menubar-slot">
          <button
            className={"menubar-title" + (open === i ? " open" : "")}
            role="menuitem"
            tabIndex={-1}
            onClick={() => show(open === i ? null : i)}
            onMouseEnter={() => open !== null && open !== i && show(i)}
          >
            {m.title}
          </button>
          {open === i && (
            <div className="menubar-drop" role="menu">
              {items.map((it, j) =>
                it.separator ? (
                  <div key={j} className="menu-sep" />
                ) : (
                  <button
                    key={j}
                    className={"menu-item" + (j === hi ? " hi" : "")}
                    role="menuitemcheckbox"
                    aria-checked={it.checked}
                    tabIndex={-1}
                    disabled={!it.run}
                    onMouseEnter={() => setHi(it.run ? j : -1)}
                    onClick={() => choose(it)}
                  >
                    <span className="menu-check">{it.checked ? "✓" : ""}</span>
                    <span className="menu-label">{it.label}</span>
                    {it.shortcut && <span className="menu-shortcut">{it.shortcut}</span>}
                  </button>
                ),
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * Undo / Cut / Copy / ... for whatever has focus: first offered to it as the
 * usual Ctrl shortcut (the grid and SQL editor handle their own), then done
 * natively for plain text fields.
 */
export function editCommand(key: "z" | "y" | "x" | "c" | "v" | "a") {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return;
  const ev = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
  if (ev.defaultPrevented) return;
  if (key === "v") {
    navigator.clipboard
      .readText()
      .then((t) => t && document.execCommand("insertText", false, t))
      .catch(() => {});
    return;
  }
  document.execCommand({ z: "undo", y: "redo", x: "cut", c: "copy", a: "selectAll" }[key]);
}
