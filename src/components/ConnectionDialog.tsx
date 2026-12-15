import { useState } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, Driver, SecretField } from "../types";
import { DRIVERS, driverInfo } from "../dialect";
import { api, errorText } from "../api";
import { DriverIcon } from "./DriverIcon";
import { DialogHead } from "./DialogHead";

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
    sslCertFile: "",
    sslKeyFile: "",
    color: "",
    folder: "",
    sshEnabled: false,
    sshHost: "",
    sshPort: 22,
    sshUser: "root",
    sshAuth: "password",
    sshKeyFile: "",
    httpEnabled: false,
    httpUrl: "",
    httpBase64: false,
    httpUser: "",
  };
}

/** Fills tunnel fields missing from profiles saved by older versions. */
function withDefaults(c: ConnectionConfig): ConnectionConfig {
  const d = emptyConnection(c.driver);
  const out = { ...c };
  for (const k of ["sslCertFile", "sslKeyFile", "sshEnabled", "sshHost", "sshPort", "sshUser", "sshAuth", "sshKeyFile", "httpEnabled", "httpUrl", "httpBase64", "httpUser"] as const) {
    if (out[k] === undefined || out[k] === null || (k === "sshPort" && !out.sshPort) || (k === "sshAuth" && !out.sshAuth)) {
      (out as Record<string, unknown>)[k] = d[k];
    }
  }
  return out;
}

type Tab = "general" | "ssh" | "http";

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
  const [c, setC] = useState<ConnectionConfig>(() => withDefaults(initial));
  const [tab, setTab] = useState<Tab>("general");
  /** Secrets the user typed this time; untouched ones keep the saved value. */
  const [secrets, setSecrets] = useState<Partial<Record<SecretField, string>>>({});
  const secretInput = (field: SecretField, placeholder = "") => (
    <input
      type="password"
      value={secrets[field] ?? ""}
      placeholder={isNew ? placeholder : "unchanged (leave empty to keep the saved one)"}
      onChange={(e) => setSecrets((x) => ({ ...x, [field]: e.target.value }))}
      autoComplete="new-password"
    />
  );
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const set = (patch: Partial<ConnectionConfig>) => setC((x) => ({ ...x, ...patch }));

  /** Anything typed or changed; picking another database type alone (which only swaps defaults) doesn't count. */
  const isDirty = () => {
    if (Object.values(secrets).some(Boolean)) return true;
    const before = isNew && c.driver !== initial.driver ? { ...emptyConnection(c.driver), folder: initial.folder } : withDefaults(initial);
    return (Object.keys(before) as (keyof ConnectionConfig)[]).some((k) => c[k] !== before[k]);
  };

  /** Cancel and the X: ask first when there is something to lose. */
  const close = async () => {
    if (isDirty()) {
      const msg = isNew ? "Discard this new connection?" : `Discard your changes to “${initial.name}”?`;
      if (!(await ask(msg, { title: "Unsaved changes", kind: "warning", okLabel: "Discard", cancelLabel: "Keep editing" }))) return;
    }
    onClose();
  };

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
    for (const f of ["password", "sshPassword", "sshPassphrase", "httpPassword"] as const) {
      if (secrets[f] !== undefined) out[f] = secrets[f];
      else delete out[f];
    }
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

  const certSupported = ["mysql", "mariadb", "postgres"].includes(c.driver);
  const browseCert = async (field: "sslCertFile" | "sslKeyFile") => {
    const path = await open({ filters: [{ name: "PEM file", extensions: ["pem", "crt", "cer", "key", "*"] }] });
    if (typeof path === "string") set({ [field]: path });
  };

  const browseKey = async () => {
    const path = await open({ filters: [{ name: "Private key", extensions: ["*"] }] });
    if (typeof path === "string") set({ sshKeyFile: path });
  };

  const httpSupported = ["mysql", "mariadb", "postgres"].includes(c.driver);
  const tunnelScript = c.driver === "postgres" ? "ntunnel_pgsql.php" : "ntunnel_mysql.php";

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
    // A click outside does nothing: too easy to lose a filled form by accident.
    <div className="modal-backdrop">
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogHead title={isNew ? "New connection" : "Edit connection"} onClose={close} />
        <div className="modal-body">
          <div className="driver-picker">
            {DRIVERS.map((d) => (
              <button
                type="button"
                key={d.id}
                className={"driver-option" + (c.driver === d.id ? " active" : "")}
                onClick={() => changeDriver(d.id)}
              >
                <DriverIcon driver={d.id} size={22} />
                {d.label}
              </button>
            ))}
          </div>

          {!sqlite && (
            <div className="conn-tabs">
              {(
                [
                  ["general", "General", false],
                  ["ssh", "SSH", c.sshEnabled],
                  ["http", "HTTP", c.httpEnabled],
                ] as const
              ).map(([id, label, on]) => (
                <button type="button" key={id} className={"conn-tab" + (tab === id ? " active" : "")} onClick={() => setTab(id)}>
                  {label}
                  {on && <span className="tunnel-on" title="Tunnel on" />}
                </button>
              ))}
            </div>
          )}

          {(sqlite || tab === "general") && (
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
                {(c.sshEnabled || c.httpEnabled) && (
                  <>
                    <label />
                    <p className="hint tunnel-hint">
                      Through the {c.sshEnabled ? "SSH" : "HTTP"} tunnel: enter the host and port as seen from the{" "}
                      {c.sshEnabled ? "SSH server" : "web server"}, usually <code>localhost</code>.
                    </p>
                  </>
                )}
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
                  placeholder={c.driver === "mssql" ? "empty = your Windows login, or DOMAIN\\user" : ""}
                  spellCheck={false}
                />

                <label>Password</label>
                {secretInput("password")}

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
                {c.ssl && certSupported && !c.httpEnabled && (
                  <>
                    <label>Client certificate</label>
                    <div className="row">
                      <input value={c.sslCertFile} onChange={(e) => set({ sslCertFile: e.target.value })} placeholder="optional, PEM (client-cert.pem)" spellCheck={false} />
                      <button type="button" className="btn" onClick={() => browseCert("sslCertFile")}>Browse…</button>
                    </div>
                    <label>Client key</label>
                    <div className="row">
                      <input value={c.sslKeyFile} onChange={(e) => set({ sslKeyFile: e.target.value })} placeholder="PEM (client-key.pem); empty = inside the certificate file" spellCheck={false} />
                      <button type="button" className="btn" onClick={() => browseCert("sslKeyFile")}>Browse…</button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
          )}

          {!sqlite && tab === "ssh" && (
            <div className="form">
              <label />
              <label className="check">
                <input
                  type="checkbox"
                  checked={c.sshEnabled}
                  onChange={(e) => set({ sshEnabled: e.target.checked, ...(e.target.checked ? { httpEnabled: false } : {}) })}
                />
                Use SSH tunnel
              </label>
              <fieldset className="form-sub" disabled={!c.sshEnabled}>
                <label>Host</label>
                <div className="row">
                  <input value={c.sshHost} onChange={(e) => set({ sshHost: e.target.value })} placeholder="ssh.example.com" spellCheck={false} />
                  <span className="muted">Port</span>
                  <input className="port" type="number" value={c.sshPort || ""} onChange={(e) => set({ sshPort: Number(e.target.value) || 0 })} />
                </div>
                <label>User name</label>
                <input value={c.sshUser} onChange={(e) => set({ sshUser: e.target.value })} spellCheck={false} />
                <label>Authentication</label>
                <div className="segmented">
                  <button type="button" className={c.sshAuth !== "key" ? "active" : ""} onClick={() => set({ sshAuth: "password" })}>
                    Password
                  </button>
                  <button type="button" className={c.sshAuth === "key" ? "active" : ""} onClick={() => set({ sshAuth: "key" })}>
                    Public key
                  </button>
                </div>
                {c.sshAuth === "key" ? (
                  <>
                    <label>Private key</label>
                    <div className="row">
                      <input value={c.sshKeyFile} onChange={(e) => set({ sshKeyFile: e.target.value })} placeholder="C:\Users\you\.ssh\id_ed25519" spellCheck={false} />
                      <button type="button" className="btn" onClick={browseKey}>Browse…</button>
                    </div>
                    <label>Passphrase</label>
                    {secretInput("sshPassphrase", "if the key has one")}
                  </>
                ) : (
                  <>
                    <label>Password</label>
                    {secretInput("sshPassword")}
                  </>
                )}
              </fieldset>
              <label />
              <p className="hint">
                EverySQL logs in to the SSH server and reaches the database from there. On the General tab, use the database host as the SSH server sees it (usually <code>localhost</code>).
              </p>
            </div>
          )}

          {!sqlite && tab === "http" && (
            <div className="form">
              <label />
              <label className="check">
                <input
                  type="checkbox"
                  checked={c.httpEnabled}
                  disabled={!httpSupported && !c.httpEnabled}
                  onChange={(e) => set({ httpEnabled: e.target.checked, ...(e.target.checked ? { sshEnabled: false } : {}) })}
                />
                Use HTTP tunnel
              </label>
              {!httpSupported ? (
                <>
                  <label />
                  <p className="hint">The HTTP tunnel works with MySQL, MariaDB and PostgreSQL.</p>
                </>
              ) : (
                <fieldset className="form-sub" disabled={!c.httpEnabled}>
                  <label>Tunnel URL</label>
                  <input value={c.httpUrl} onChange={(e) => set({ httpUrl: e.target.value })} placeholder={`https://example.com/${tunnelScript}`} spellCheck={false} />
                  <label />
                  <label className="check">
                    <input type="checkbox" checked={c.httpBase64} onChange={(e) => set({ httpBase64: e.target.checked })} />
                    Encode outgoing queries with base64
                  </label>
                  <label>HTTP user</label>
                  <input value={c.httpUser} onChange={(e) => set({ httpUser: e.target.value })} placeholder="only if the URL asks for a login" spellCheck={false} />
                  <label>HTTP password</label>
                  {secretInput("httpPassword")}
                </fieldset>
              )}
              <label />
              <p className="hint">
                Uses the same <code>{tunnelScript}</code> script as Navicat, placed on your web server. Each request opens a new database connection, so a transaction only lasts within one run.
              </p>
            </div>
          )}

          {c.driver === "oracle" && (
            <p className="hint">Oracle needs Oracle Instant Client installed on this computer.</p>
          )}

          {result && <pre className={"test-result " + (result.ok ? "ok" : "fail")}>{result.text}</pre>}

          <div className="modal-actions">
            <button type="button" className="btn" onClick={test} disabled={testing}>
              {testing ? "Testing…" : "Test connection"}
            </button>
            <div className="spacer" />
            <button type="button" className="btn" onClick={close}>Cancel</button>
            <button type="submit" className="btn primary" disabled={saving}>Save</button>
          </div>
        </div>
      </form>
    </div>
  );
}

function defaultName(c: ConnectionConfig) {
  if (c.driver === "sqlite") return c.file.split(/[\\/]/).pop() || "SQLite";
  return `${driverInfo(c.driver).label} @ ${c.host || "localhost"}`;
}
