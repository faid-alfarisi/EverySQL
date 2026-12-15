import { useEffect, useMemo, useState } from "react";
import type { ConnectionConfig, Driver } from "../types";
import { api, errorText, queryOne } from "../api";
import { driverInfo, quoteIdent, quoteLiteral } from "../dialect";
import { DialogHead } from "./DialogHead";

export interface CreateDbOptions {
  name: string;
  charset: string;
  collation: string;
  owner: string;
  password: string;
}

/** Oracle folds unquoted names to upper case; do the same so the schema is usable unquoted. */
export const oracleName = (n: string) => (/^[a-z][a-z0-9_$#]*$/i.test(n) ? n.toUpperCase() : n);

/** The statements that create a database (an Oracle schema is a user). */
export function createDatabaseSql(d: Driver, o: CreateDbOptions): string[] {
  const name = o.name.trim();
  switch (d) {
    case "mysql":
    case "mariadb": {
      let s = `CREATE DATABASE ${quoteIdent(d, name)}`;
      if (o.charset) s += ` CHARACTER SET ${o.charset}`;
      if (o.collation) s += ` COLLATE ${o.collation}`;
      return [s];
    }
    case "postgres": {
      let s = `CREATE DATABASE ${quoteIdent(d, name)}`;
      if (o.owner.trim()) s += ` OWNER ${quoteIdent(d, o.owner.trim())}`;
      if (o.charset) s += ` ENCODING ${quoteLiteral(d, o.charset)} TEMPLATE template0`;
      return [s];
    }
    case "mssql":
      return [`CREATE DATABASE ${quoteIdent(d, name)}${o.collation ? ` COLLATE ${o.collation}` : ""}`];
    case "oracle": {
      const user = quoteIdent(d, oracleName(name));
      return [
        `CREATE USER ${user} IDENTIFIED BY ${quoteIdent(d, o.password)}`,
        `GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE SEQUENCE, CREATE PROCEDURE, CREATE TRIGGER TO ${user}`,
        `ALTER USER ${user} QUOTA UNLIMITED ON USERS`,
      ];
    }
    case "sqlite":
      return [];
  }
}

export function CreateDatabaseDialog({
  conn,
  onClose,
  onCreated,
}: {
  conn: ConnectionConfig;
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const d = conn.driver;
  const isMy = d === "mysql" || d === "mariadb";
  const [o, setO] = useState<CreateDbOptions>({
    name: "",
    charset: isMy ? "utf8mb4" : d === "postgres" ? "UTF8" : "",
    collation: "",
    owner: "",
    password: "",
  });
  const [charsets, setCharsets] = useState<string[]>([]);
  const [collations, setCollations] = useState<{ name: string; charset: string; isDefault: boolean }[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<CreateDbOptions>) => setO((x) => ({ ...x, ...patch }));

  // Choices offered by the server.
  useEffect(() => {
    if (isMy) {
      queryOne(conn.id, undefined, "SELECT CHARACTER_SET_NAME FROM information_schema.CHARACTER_SETS ORDER BY 1")
        .then((r) => setCharsets(r.rows.map((x) => x[0] ?? "")))
        .catch(() => {});
      queryOne(conn.id, undefined, "SELECT COLLATION_NAME, CHARACTER_SET_NAME, IS_DEFAULT FROM information_schema.COLLATIONS ORDER BY 1")
        .then((r) => setCollations(r.rows.map((x) => ({ name: x[0] ?? "", charset: x[1] ?? "", isDefault: x[2] === "Yes" }))))
        .catch(() => {});
    } else if (d === "mssql") {
      queryOne(conn.id, undefined, "SELECT name FROM sys.fn_helpcollations() ORDER BY name")
        .then((r) => setCollations(r.rows.map((x) => ({ name: x[0] ?? "", charset: "", isDefault: false }))))
        .catch(() => {});
    }
  }, [conn.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const collationChoices = useMemo(
    () => (isMy ? collations.filter((c) => !o.charset || c.charset === o.charset) : collations),
    [collations, o.charset, isMy],
  );

  const statements = createDatabaseSql(d, o);
  const invalid = !o.name.trim() || (d === "oracle" && !o.password);

  const create = async () => {
    setRunning(true);
    setError(null);
    try {
      const results = await api.execute(conn.id, undefined, statements.join(";\n"), { split: true });
      const failed = results.find((r) => r.error);
      if (failed) throw new Error(failed.error ?? "Failed");
      onCreated(d === "oracle" ? oracleName(o.name.trim()) : o.name.trim());
    } catch (e) {
      setError(errorText(e));
      setRunning(false);
    }
  };

  const label = d === "oracle" ? "schema" : "database";

  return (
    <div className="modal-backdrop">
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault();
          if (!invalid) create();
        }}
      >
        <DialogHead title={`New ${label}`} onClose={onClose} disabled={running} />
        <div className="modal-body">
          <div className="form">
            <label>Connection</label>
            <div>
              <b>{conn.name}</b> <span className="muted small">({driverInfo(d).label})</span>
            </div>

            <label>{d === "oracle" ? "Schema (user)" : "Name"}</label>
            <input autoFocus value={o.name} onChange={(e) => set({ name: e.target.value })} spellCheck={false} />

            {isMy && (
              <>
                <label>Character set</label>
                <select value={o.charset} onChange={(e) => set({ charset: e.target.value, collation: "" })}>
                  <option value="">server default</option>
                  {(charsets.length ? charsets : ["utf8mb4"]).map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
                <label>Collation</label>
                <select value={o.collation} onChange={(e) => set({ collation: e.target.value })}>
                  <option value="">default{o.charset ? ` for ${o.charset}` : ""}</option>
                  {collationChoices.map((c) => (
                    <option key={c.name} value={c.name}>{c.name}{c.isDefault ? " (default)" : ""}</option>
                  ))}
                </select>
              </>
            )}

            {d === "postgres" && (
              <>
                <label>Encoding</label>
                <select value={o.charset} onChange={(e) => set({ charset: e.target.value })}>
                  <option value="">server default</option>
                  {["UTF8", "LATIN1", "WIN1252", "SQL_ASCII"].map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
                <label>Owner</label>
                <input value={o.owner} onChange={(e) => set({ owner: e.target.value })} placeholder="current user" spellCheck={false} />
              </>
            )}

            {d === "mssql" && (
              <>
                <label>Collation</label>
                <input value={o.collation} list="mssql-collations" onChange={(e) => set({ collation: e.target.value })} placeholder="server default" spellCheck={false} />
                <datalist id="mssql-collations">
                  {collations.map((c) => (
                    <option key={c.name} value={c.name} />
                  ))}
                </datalist>
              </>
            )}

            {d === "oracle" && (
              <>
                <label>Password</label>
                <input type="password" value={o.password} onChange={(e) => set({ password: e.target.value })} />
              </>
            )}
          </div>

          {d === "oracle" && (
            <p className="hint">
              In Oracle a schema is a user. This creates the user, lets it log in and create objects, and gives it space on the USERS tablespace. Your connection needs the CREATE USER privilege.
            </p>
          )}

          {o.name.trim() && <pre className="sql-preview">{statements.map((s) => s.replace(/IDENTIFIED BY ".*"$/, 'IDENTIFIED BY "••••"')).join(";\n") + ";"}</pre>}
          {error && <pre className="test-result fail">{error}</pre>}

          <div className="modal-actions">
            <div className="spacer" />
            <button type="button" className="btn" onClick={onClose} disabled={running}>Cancel</button>
            <button type="submit" className="btn primary" disabled={invalid || running}>
              {running ? "Creating…" : `Create ${label}`}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- drop

const SYSTEM_DBS: Record<Driver, string[]> = {
  mysql: ["mysql", "information_schema", "performance_schema", "sys"],
  mariadb: ["mysql", "information_schema", "performance_schema", "sys"],
  postgres: ["postgres", "template0", "template1"],
  mssql: ["master", "model", "msdb", "tempdb"],
  oracle: ["SYS", "SYSTEM", "XDB", "OUTLN", "DBSNMP", "APPQOSSYS", "AUDSYS", "GSMADMIN_INTERNAL"],
  sqlite: ["main", "temp"],
};

export const isSystemDatabase = (d: Driver, name: string) =>
  SYSTEM_DBS[d].some((x) => x.toLowerCase() === name.toLowerCase());

/** The statements that drop a database; `force` also disconnects other users. */
export function dropDatabaseSql(d: Driver, name: string, force: boolean): string[] {
  const q = quoteIdent(d, name);
  switch (d) {
    case "mysql":
    case "mariadb":
      return [`DROP DATABASE ${q}`];
    case "postgres":
      return [`DROP DATABASE ${q}${force ? " WITH (FORCE)" : ""}`];
    case "mssql":
      return force
        ? [`ALTER DATABASE ${q} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`, `DROP DATABASE ${q}`]
        : [`DROP DATABASE ${q}`];
    case "oracle":
      return [`DROP USER ${q} CASCADE`];
    case "sqlite":
      return [`DETACH DATABASE ${q}`];
  }
}

/** A database to run the DROP from: never the one being dropped. */
function dropFrom(d: Driver, name: string): string | undefined {
  if (d === "postgres") return name === "template1" ? "postgres" : name === "postgres" ? "template1" : "postgres";
  if (d === "mssql") return "master";
  return undefined;
}

export function DropDatabaseDialog({
  conn,
  database,
  onClose,
  onDropped,
}: {
  conn: ConnectionConfig;
  database: string;
  onClose: () => void;
  onDropped: () => void;
}) {
  const d = conn.driver;
  const [typed, setTyped] = useState("");
  const [force, setForce] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const system = isSystemDatabase(d, database);
  const statements = dropDatabaseSql(d, database, force);
  const label = d === "oracle" ? "schema" : "database";
  const confirmed = typed === database && !system;

  const drop = async () => {
    setRunning(true);
    setError(null);
    try {
      // Our own open session on that database would block the DROP.
      await api.closeDatabaseSessions(conn.id, database);
      const results = await api.execute(conn.id, dropFrom(d, database), statements.join(";\n"), { split: true });
      const failed = results.find((r) => r.error);
      if (failed) throw new Error(failed.error ?? "Failed");
      onDropped();
    } catch (e) {
      setError(errorText(e));
      setRunning(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault();
          if (confirmed) drop();
        }}
      >
        <DialogHead title={`Drop ${label} “${database}”`} onClose={onClose} disabled={running} danger />
        <div className="modal-body">
          <p className="danger-box">
            This permanently deletes the {label} <b>{database}</b> on <b>{conn.name}</b>
            {d === "oracle" ? ", the user, and every table, view and other object it owns" : " and everything in it"}.
            It cannot be undone. Make a dump first (right-click → Dump SQL file…) if you might need the data.
          </p>
          {system && <p className="hint error-text">“{database}” is a system {label}; EverySQL won’t drop it.</p>}

          {!system && (
            <>
              <label className="field-label">
                Type <b>{database}</b> to confirm
              </label>
              <input className="full" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} spellCheck={false} />
              {(d === "postgres" || d === "mssql") && (
                <label className="check" style={{ marginTop: 12 }}>
                  <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                  {d === "postgres"
                    ? "Disconnect other sessions using it (WITH FORCE, PostgreSQL 13+)"
                    : "Disconnect other sessions using it (rolls back their open transactions)"}
                </label>
              )}
              <pre className="sql-preview">{statements.join(";\n") + ";"}</pre>
            </>
          )}
          {error && <pre className="test-result fail">{error}</pre>}

          <div className="modal-actions">
            <div className="spacer" />
            <button type="button" className="btn" onClick={onClose} disabled={running}>Cancel</button>
            <button type="submit" className="btn danger" disabled={!confirmed || running}>
              {running ? "Dropping…" : `Drop ${label}`}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
