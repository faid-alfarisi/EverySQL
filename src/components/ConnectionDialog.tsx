import { useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, Driver } from "../types";
import { DRIVERS, driverInfo } from "../dialect";
import { api, errorText } from "../api";

export function emptyConnection(driver: Driver = "mysql"): ConnectionConfig {
  return {
    id: "",
    name: "",
    driver,
    host: driver === "sqlite" ? "" : "localhost",
    port: driverInfo(driver).port,
    user: { mysql: "root", mariadb: "root", postgres: "postgres", mssql: "sa", oracle: "system", sqlite: "" }[driver],
    database: driver === "oracle" ? "XEPDB1" : "",
    file: "",
    ssl: false,
    color: "",
    folder: "",
  };
}

export function ConnectionDialog({
  initial,
  folders,
  onClose,
  onSaved,
}: {
  initial: ConnectionConfig;
  folders: string[];
  onClose: () => void;
  onSaved: (c: ConnectionConfig) => void;
}) {
  const isNew = !initial.id;
  const [c, setC] = useState<ConnectionConfig>(initial);
  const [password, setPassword] = useState<string>("");
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const set = (patch: Partial<ConnectionConfig>) => setC((x) => ({ ...x, ...patch }));

  const changeDriver = (driver: Driver) => {
    const base = emptyConnection(driver);
    // Keep what the user typed, but swap defaults that belonged to the old driver.
    const prev = emptyConnection(c.driver);
    setC({
      ...c,
      driver,
      port: c.port === prev.port ? base.port : c.port,
      user: c.user === prev.user ? base.user : c.user,
      host: driver === "sqlite" ? "" : c.host || "localhost",
      database: c.database === prev.database ? base.database : c.database,
    });
    setResult(null);
  };

  const payload = (): ConnectionConfig => {
    const out: ConnectionConfig = {
      ...c,
      name: c.name.trim() || defaultName(c),
      folder: c.folder.trim().replace(/^\/+|\/+$/g, ""),
    };
    if (passwordTouched) out.password = password;
    else delete out.password;
    return out;
  };

  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      const version = await api.testConnection(payload());
      setResult({ ok: true, text: "Connected. " + version.split("\n")[0] });
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
    }
  };

  const submit = async () => {
    setSaving(true);
    try {
      onSaved(await api.saveConnection(payload()));
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
      setSaving(false);
    }
  };

  const browse = async (create: boolean) => {
    const filters = [
      { name: "SQLite database", extensions: ["db", "sqlite", "sqlite3", "db3"] },
      { name: "All files", extensions: ["*"] },
    ];
    const path = create ? await save({ filters, defaultPath: "database.db" }) : await open({ filters });
    if (typeof path === "string") set({ file: path, name: c.name || path.split(/[\\/]/).pop() || "" });
  };

  const sqlite = c.driver === "sqlite";

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <form
        className="modal"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2>{isNew ? "New connection" : "Edit connection"}</h2>

        <div className="driver-picker">
          {DRIVERS.map((d) => (
            <button
              type="button"
              key={d.id}
              className={"driver-option" + (c.driver === d.id ? " active" : "")}
              onClick={() => changeDriver(d.id)}
            >
              <span className="driver-badge" style={{ background: d.color }}>{d.short}</span>
              {d.label}
            </button>
          ))}
        </div>

        <div className="form">
          <label>Name</label>
          <input value={c.name} placeholder={defaultName(c)} onChange={(e) => set({ name: e.target.value })} autoFocus />

          <label>Folder</label>
          <input value={c.folder} placeholder="none (top level)" list="conn-folders" onChange={(e) => set({ folder: e.target.value })} />
          <datalist id="conn-folders">
            {folders.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>

          {sqlite ? (
            <>
              <label>Database file</label>
              <div className="row">
                <input value={c.file} onChange={(e) => set({ file: e.target.value })} placeholder="C:\path\to\database.db" spellCheck={false} />
                <button type="button" className="btn" onClick={() => browse(false)}>Open…</button>
                <button type="button" className="btn" onClick={() => browse(true)}>New…</button>
              </div>
            </>
          ) : (
            <>
              <label>Host</label>
              <div className="row">
                <input value={c.host} onChange={(e) => set({ host: e.target.value })} spellCheck={false} />
                <span className="muted">Port</span>
                <input className="port" type="number" value={c.port || ""} onChange={(e) => set({ port: Number(e.target.value) || 0 })} />
              </div>

              <label>User</label>
              <input
                value={c.user}
                onChange={(e) => set({ user: e.target.value })}
                placeholder={c.driver === "mssql" ? "empty = Windows authentication" : ""}
                spellCheck={false}
              />

              <label>Password</label>
              <input
                type="password"
                value={password}
                placeholder={isNew ? "" : "unchanged (leave empty to keep the saved password)"}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setPasswordTouched(true);
                }}
              />

              <label>{c.driver === "oracle" ? "Service name" : "Database"}</label>
              <input
                value={c.database}
                onChange={(e) => set({ database: e.target.value })}
                placeholder={c.driver === "oracle" ? "e.g. XEPDB1, ORCLPDB1" : "optional"}
                spellCheck={false}
              />

              <label />
              <label className="check">
                <input type="checkbox" checked={c.ssl} onChange={(e) => set({ ssl: e.target.checked })} />
                Use SSL/TLS (certificate not verified)
              </label>
            </>
          )}
        </div>

        {c.driver === "oracle" && (
          <p className="hint">Oracle needs Oracle Instant Client installed on this computer.</p>
        )}

        {result && <pre className={"test-result " + (result.ok ? "ok" : "fail")}>{result.text}</pre>}

        <div className="modal-actions">
          <button type="button" className="btn" onClick={test} disabled={testing}>
            {testing ? "Testing…" : "Test connection"}
          </button>
          <div className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={saving}>Save</button>
        </div>
      </form>
    </div>
  );
}

function defaultName(c: ConnectionConfig) {
  if (c.driver === "sqlite") return c.file.split(/[\\/]/).pop() || "SQLite";
  return `${driverInfo(c.driver).label} @ ${c.host || "localhost"}`;
}
