import { useEffect, useState } from "react";
import { ask, save as saveDialog, open as openDialog } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig } from "../types";
import { api, errorText } from "../api";
import { DialogHead } from "./DialogHead";
import { DEFAULT_SETTINGS, PAGE_SIZES, getSettings, isDark, saveSettings, useSettings, type Settings, type Theme } from "../settings";

/** Tools › Settings. Changes apply when saved; the theme previews as you pick it. */
export function SettingsDialog({ onClose, storePath }: { onClose: () => void; storePath?: string }) {
  const saved = useSettings();
  const [s, setS] = useState<Settings>(saved);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Settings>) => setS((cur) => ({ ...cur, ...patch }));

  // Preview the theme while choosing; Cancel puts the saved one back.
  useEffect(() => {
    document.documentElement.dataset.theme = isDark(s.theme) ? "dark" : "light";
  }, [s.theme]);
  useEffect(
    () => () => {
      document.documentElement.dataset.theme = isDark(getSettings().theme) ? "dark" : "light";
    },
    [],
  );

  const submit = async () => {
    try {
      await saveSettings(s);
      onClose();
    } catch (e) {
      setError(errorText(e));
    }
  };

  /** Cancel, X and Esc: ask first if anything was changed. */
  const close = async () => {
    const changed = (Object.keys(s) as (keyof Settings)[]).some((k) => s[k] !== saved[k]);
    if (changed && !(await ask("Discard your changes to the settings?", { title: "Unsaved changes", kind: "warning", okLabel: "Discard", cancelLabel: "Keep editing" }))) return;
    onClose();
  };

  const themes: { id: Theme; label: string }[] = [
    { id: "auto", label: "Auto (follow Windows)" },
    { id: "light", label: "Light" },
    { id: "dark", label: "Dark" },
  ];

  return (
    <div className="modal-backdrop">
      <form
        className="modal settings"
        noValidate
        onKeyDown={(e) => e.key === "Escape" && close()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogHead title="Settings" onClose={close} />
        <div className="modal-body">
          <h3 className="settings-group">Appearance</h3>
          <div className="form">
            <label>Theme</label>
            <div className="segmented">
              {themes.map((t) => (
                <button type="button" key={t.id} className={s.theme === t.id ? "active" : ""} onClick={() => set({ theme: t.id })}>
                  {t.label}
                </button>
              ))}
            </div>
            <label>Editor font size</label>
            <div className="row">
              <input
                type="number"
                className="port"
                min={9}
                max={28}
                value={s.editorFontSize}
                onChange={(e) => set({ editorFontSize: Number(e.target.value) })}
              />
              <span className="muted small">px · SQL editor and cell editor</span>
            </div>
          </div>

          <h3 className="settings-group">Tables</h3>
          <div className="form">
            <label>Rows per page</label>
            <div className="row">
              <select value={s.pageSize} onChange={(e) => set({ pageSize: Number(e.target.value) })}>
                {[...new Set([...PAGE_SIZES, s.pageSize])].sort((a, b) => a - b).map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <span className="muted small">when a table opens</span>
            </div>
            <span />
            <label className="check">
              <input type="checkbox" checked={s.showColumnTypes} onChange={(e) => set({ showColumnTypes: e.target.checked })} />
              Show data types under column names
            </label>
            <span />
            <label className="check">
              <input type="checkbox" checked={s.wheelMovesRow} onChange={(e) => set({ wheelMovesRow: e.target.checked })} />
              Mouse wheel moves the selected row
            </label>
          </div>

          <h3 className="settings-group">Queries</h3>
          <div className="form">
            <label>Max rows</label>
            <div className="row">
              <input
                type="number"
                min={1}
                value={s.queryMaxRows}
                onChange={(e) => set({ queryMaxRows: Number(e.target.value) })}
                style={{ width: 120 }}
              />
              <span className="muted small">fetched per result in query tabs</span>
            </div>
          </div>

          {storePath && (
            <p className="hint">
              Saved with your connections in <span title={storePath}>{storePath.split(/[\\/]/).pop()}</span>.
            </p>
          )}
          {error && <p className="test-result err">{error}</p>}

          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => setS(DEFAULT_SETTINGS)}>
              Restore defaults
            </button>
            <div className="spacer" />
            <button type="button" className="btn" onClick={close}>
              Cancel
            </button>
            <button type="submit" className="btn primary">
              Save
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

/** File › Export Connections. */
export function ExportConnectionsDialog({ connections, onClose }: { connections: ConnectionConfig[]; onClose: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(connections.map((c) => c.id)));
  const [withPasswords, setWithPasswords] = useState(true);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const all = picked.size === connections.length;

  const run = async () => {
    const path = await saveDialog({ defaultPath: "everysql-connections-export.json", filters: [{ name: "EverySQL connections", extensions: ["json"] }] });
    if (!path) return;
    try {
      const n = await api.exportConnections(path, all ? null : [...picked], withPasswords);
      setResult({ ok: true, text: `Exported ${n} connection${n === 1 ? "" : "s"} to ${path}` });
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    }
  };

  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div className="modal-backdrop">
      <div className="modal" onKeyDown={(e) => e.key === "Escape" && onClose()}>
        <DialogHead title="Export connections" onClose={onClose} />
        <div className="modal-body">
          <label className="check-line">
            <input type="checkbox" checked={all} onChange={() => setPicked(all ? new Set() : new Set(connections.map((c) => c.id)))} />
            <strong>All connections</strong> <span className="muted">({picked.size} of {connections.length} selected)</span>
          </label>
          <div className="export-list">
            {connections.map((c) => (
              <label key={c.id} className="check-line">
                <input type="checkbox" checked={picked.has(c.id)} onChange={() => toggle(c.id)} />
                {c.name || c.host || c.file}
                {c.folder && <span className="muted small"> · {c.folder}</span>}
              </label>
            ))}
          </div>
          <label className="check-line">
            <input type="checkbox" checked={withPasswords} onChange={(e) => setWithPasswords(e.target.checked)} />
            Include saved passwords (encrypted)
          </label>
          <p className="hint">
            The file can be imported into EverySQL on any computer with File › Import Connections. Anyone with EverySQL can use passwords in it, so keep the file private.
          </p>
          {result && <p className={"test-result " + (result.ok ? "ok" : "err")}>{result.text}</p>}
          <div className="modal-actions">
            <div className="spacer" />
            <button className="btn" onClick={onClose}>
              {result?.ok ? "Close" : "Cancel"}
            </button>
            <button className="btn primary" onClick={run} disabled={!picked.size} autoFocus>
              Export…
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** File › Import Connections: pick a file, import, report. Returns a message for the user, or null if cancelled. */
export async function importConnectionsFromFile(): Promise<{ ok: boolean; text: string } | null> {
  const path = await openDialog({ filters: [{ name: "EverySQL connections", extensions: ["json"] }, { name: "All files", extensions: ["*"] }] });
  if (typeof path !== "string") return null;
  try {
    const r = await api.importConnections(path);
    const parts = [r.added && `${r.added} added`, r.updated && `${r.updated} updated`].filter(Boolean).join(", ");
    return { ok: true, text: `Imported connections: ${parts || "nothing new"}.` };
  } catch (e) {
    return { ok: false, text: errorText(e) };
  }
}
