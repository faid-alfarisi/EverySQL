import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, DbObject, FileSummary } from "../types";
import { api, errorText, listDatabases, listObjects } from "../api";
import { databaseLabel, driverInfo, hasSchemas } from "../dialect";
import { DialogHead } from "./DialogHead";
import { Cancelled, copyTable, dumpToFile, type Task } from "../transfer";

// ---------------------------------------------------------------- shared progress view

type RunState = "idle" | "running" | "done" | "failed" | "cancelled";

function useTaskRunner() {
  const [state, setState] = useState<RunState>("idle");
  const [log, setLog] = useState<string>("");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef(false);
  const started = useRef(0);

  const run = async (fn: (t: Task) => Promise<void>) => {
    cancelRef.current = false;
    started.current = Date.now();
    setState("running");
    setError(null);
    setProgress(null);
    try {
      await fn({
        log: setLog,
        progress: (done, total) => setProgress({ done, total }),
        cancelled: () => cancelRef.current,
      });
      setState("done");
    } catch (e) {
      if (e instanceof Cancelled) setState("cancelled");
      else {
        setError(errorText(e));
        setState("failed");
      }
    }
  };
  const cancel = () => {
    cancelRef.current = true;
  };
  const elapsed = () => ((Date.now() - started.current) / 1000).toFixed(1) + " s";
  return { state, log, progress, error, run, cancel, elapsed };
}

function ProgressView({ r, doneText }: { r: ReturnType<typeof useTaskRunner>; doneText: string }) {
  if (r.state === "idle") return null;
  const pct = r.progress && r.progress.total ? Math.round((r.progress.done / r.progress.total) * 100) : null;
  return (
    <div className="task-view">
      {r.state === "running" && (
        <>
          <div className="progress">
            <div className={"progress-bar" + (pct === null ? " indeterminate" : "")} style={{ width: pct === null ? undefined : `${pct}%` }} />
          </div>
          <div className="muted small ellipsis">{r.log || "Working…"}</div>
        </>
      )}
      {r.state === "done" && <div className="test-result ok">{doneText} ({r.elapsed()})</div>}
      {r.state === "cancelled" && <div className="test-result fail">Cancelled. {r.log}</div>}
      {r.state === "failed" && <pre className="test-result fail">{r.error}</pre>}
    </div>
  );
}

function Modal({ title, children, onClose, running, wide }: { title: string; children: React.ReactNode; onClose: () => void; running: boolean; wide?: boolean }) {
  return (
    <div className="modal-backdrop">
      <div className={"modal" + (wide ? " wide" : "")}>
        <DialogHead title={title} onClose={onClose} disabled={running} />
        <div className="modal-body">
          {children}
        </div>
      </div>
    </div>
  );
}

const target = (c: ConnectionConfig, db?: string) => `${c.name}${db ? " › " + db : ""}`;

// ---------------------------------------------------------------- Execute SQL file

export function ExecuteFileDialog({
  conn,
  database,
  onClose,
  onDone,
}: {
  conn: ConnectionConfig;
  database?: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [path, setPath] = useState("");
  const [continueOnError, setContinueOnError] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; failed: number } | null>(null);
  const [summary, setSummary] = useState<FileSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const un = listen<{ done: number; total: number; failed: number }>("sqlfile-progress", (e) => setProgress(e.payload));
    return () => {
      un.then((f) => f());
    };
  }, []);

  const browse = async () => {
    const p = await open({ filters: [{ name: "SQL", extensions: ["sql", "txt"] }, { name: "All files", extensions: ["*"] }] });
    if (typeof p === "string") setPath(p);
  };

  const start = async () => {
    setRunning(true);
    setSummary(null);
    setError(null);
    setProgress(null);
    try {
      const db = conn.driver === "sqlite" ? undefined : database;
      setSummary(await api.executeFile(conn.id, db, path, continueOnError));
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRunning(false);
    }
  };

  const pct = progress && progress.total ? Math.round((progress.done / progress.total) * 100) : null;

  return (
    <Modal title="Execute SQL file" onClose={onClose} running={running} wide>
      <div className="form">
        <label>Run on</label>
        <div><b>{target(conn, database)}</b> <span className="muted small">({driverInfo(conn.driver).label})</span></div>
        <label>File</label>
        <div className="row">
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\path\to\dump.sql" spellCheck={false} disabled={running} />
          <button className="btn" onClick={browse} disabled={running}>Browse…</button>
        </div>
        <label />
        <label className="check">
          <input type="checkbox" checked={continueOnError} onChange={(e) => setContinueOnError(e.target.checked)} disabled={running} />
          Continue when a statement fails
        </label>
      </div>
      {!database && conn.driver !== "sqlite" && (
        <p className="hint">No database selected: the file should choose one itself (e.g. <code>USE</code> / <code>CREATE DATABASE</code>).</p>
      )}

      {running && (
        <div className="task-view">
          <div className="progress">
            <div className={"progress-bar" + (pct === null ? " indeterminate" : "")} style={{ width: pct === null ? undefined : `${pct}%` }} />
          </div>
          <div className="muted small">
            {progress ? `${progress.done.toLocaleString()} / ${progress.total.toLocaleString()} statements` : "Reading file…"}
            {progress?.failed ? ` · ${progress.failed} failed` : ""}
          </div>
        </div>
      )}
      {error && <pre className="test-result fail">{error}</pre>}
      {summary && (
        <div className="task-view">
          <div className={"test-result " + (summary.failed || summary.cancelled ? "fail" : "ok")}>
            {summary.cancelled ? "Cancelled. " : ""}
            Executed {summary.executed.toLocaleString()} of {summary.total.toLocaleString()} statements
            {summary.failed ? `, ${summary.failed} failed` : ", no errors"} · {(summary.elapsedMs / 1000).toFixed(1)} s
          </div>
          {summary.errors.length > 0 && (
            <div className="error-list">
              {summary.errors.map((e) => (
                <div key={e.index} className="message error">
                  <pre className="message-sql">#{e.index}: {e.sql}</pre>
                  <pre className="message-error">{e.error}</pre>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="modal-actions">
        <div className="spacer" />
        {running ? (
          <button className="btn" onClick={() => api.cancelFile()}>Stop</button>
        ) : (
          <>
            <button className="btn" onClick={onClose}>Close</button>
            <button className="btn primary" onClick={start} disabled={!path.trim()}>{summary ? "Run again" : "Start"}</button>
          </>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- Dump SQL file

export function DumpDialog({
  conn,
  database,
  objects,
  onClose,
}: {
  conn: ConnectionConfig;
  database: string;
  objects: DbObject[];
  onClose: () => void;
}) {
  const [what, setWhat] = useState<"both" | "structure" | "data">("both");
  const [drop, setDrop] = useState(true);
  const r = useTaskRunner();
  const single = objects.length === 1 ? objects[0] : null;
  const tables = objects.filter((o) => o.type === "table").length;
  const views = objects.length - tables;
  const [path, setPath] = useState("");

  const start = async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const p = await save({
      defaultPath: `${single ? single.name : database}_${stamp}.sql`,
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!p) return;
    setPath(p);
    r.run((t) =>
      dumpToFile(conn, database, objects, p, { structure: what !== "data", data: what !== "structure", drop: drop && what !== "data" }, t),
    );
  };

  return (
    <Modal title="Dump SQL file" onClose={onClose} running={r.state === "running"}>
      <div className="form">
        <label>Source</label>
        <div>
          <b>{target(conn, database)}</b>
          <div className="muted small">
            {single ? `${single.type} ${single.schema ? single.schema + "." : ""}${single.name}` : `${tables} table(s)${views ? `, ${views} view(s)` : ""}`}
          </div>
        </div>
        <label>Contents</label>
        <div className="radio-col">
          <label className="radio"><input type="radio" checked={what === "both"} onChange={() => setWhat("both")} /> Structure and data</label>
          <label className="radio"><input type="radio" checked={what === "structure"} onChange={() => setWhat("structure")} /> Structure only</label>
          <label className="radio"><input type="radio" checked={what === "data"} onChange={() => setWhat("data")} /> Data only (INSERT statements)</label>
        </div>
        <label />
        <label className="check">
          <input type="checkbox" checked={drop} disabled={what === "data"} onChange={(e) => setDrop(e.target.checked)} />
          Add DROP before CREATE
        </label>
      </div>
      {(conn.driver === "mssql" || conn.driver === "oracle") && what !== "data" && (
        <p className="hint">For {driverInfo(conn.driver).label}, table structure is generated from column metadata: columns, defaults, identity and primary key. Other indexes and foreign keys are not included.</p>
      )}
      <ProgressView r={r} doneText={`Saved to ${path}`} />
      <div className="modal-actions">
        <div className="spacer" />
        {r.state === "running" ? (
          <button className="btn" onClick={r.cancel}>Stop</button>
        ) : (
          <>
            <button className="btn" onClick={onClose}>Close</button>
            <button className="btn primary" onClick={start}>{r.state === "idle" ? "Save as…" : "Dump again…"}</button>
          </>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- Copy table

export function CopyTableDialog({
  conn,
  database,
  object,
  connections,
  onClose,
  onDone,
}: {
  conn: ConnectionConfig;
  database: string;
  object: DbObject;
  connections: ConnectionConfig[];
  onClose: () => void;
  onDone: (target: ConnectionConfig, db: string) => void;
}) {
  const [targetId, setTargetId] = useState(conn.id);
  const [dbs, setDbs] = useState<string[]>([]);
  const [targetDb, setTargetDb] = useState("");
  const [schemas, setSchemas] = useState<string[]>([]);
  const [schema, setSchema] = useState("");
  const [name, setName] = useState(object.name);
  const [data, setData] = useState(true);
  const [drop, setDrop] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const r = useTaskRunner();
  const tc = connections.find((c) => c.id === targetId)!;

  useEffect(() => {
    setDbs([]);
    setLoadError(null);
    listDatabases(tc.id, tc.driver)
      .then((list) => {
        setDbs(list);
        setTargetDb((cur) => (list.includes(cur) ? cur : tc.id === conn.id && list.includes(database) ? database : list[0] ?? ""));
      })
      .catch((e) => setLoadError(errorText(e)));
  }, [targetId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setSchemas([]);
    if (!targetDb || !hasSchemas(tc.driver)) return;
    const def = tc.driver === "postgres" ? "public" : "dbo";
    listObjects(tc.id, tc.driver, targetDb)
      .then((objs) => {
        const list = [...new Set([def, ...objs.map((o) => o.schema ?? def)])];
        setSchemas(list);
        setSchema((cur) => (list.includes(cur) ? cur : object.schema && list.includes(object.schema) ? object.schema : def));
      })
      .catch(() => setSchemas([def]));
  }, [targetId, targetDb]); // eslint-disable-line react-hooks/exhaustive-deps

  // Copying onto itself would drop the source.
  const sameTable =
    tc.id === conn.id && targetDb === database && name === object.name && (!hasSchemas(tc.driver) || schema === (object.schema ?? schema));
  const crossType = tc.driver !== conn.driver && !(["mysql", "mariadb"].includes(tc.driver) && ["mysql", "mariadb"].includes(conn.driver));

  const start = () =>
    r.run(async (t) => {
      await copyTable(conn, database, object, {
        target: tc,
        targetDb,
        targetSchema: hasSchemas(tc.driver) ? schema : null,
        targetName: name.trim(),
        data,
        drop,
      }, t);
      onDone(tc, targetDb);
    });

  return (
    <Modal title={`Copy table “${object.name}”`} onClose={onClose} running={r.state === "running"}>
      <div className="form">
        <label>From</label>
        <div><b>{target(conn, database)}</b>{object.schema ? <span className="muted"> › {object.schema}</span> : null}</div>
        <label>To connection</label>
        <select value={targetId} onChange={(e) => setTargetId(e.target.value)} disabled={r.state === "running"}>
          {connections.map((c) => (
            <option key={c.id} value={c.id}>{c.name} ({driverInfo(c.driver).label})</option>
          ))}
        </select>
        {tc.driver !== "sqlite" && (
          <>
            <label>{databaseLabel(tc.driver)}</label>
            <select value={targetDb} onChange={(e) => setTargetDb(e.target.value)} disabled={r.state === "running"}>
              {dbs.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </>
        )}
        {hasSchemas(tc.driver) && (
          <>
            <label>Schema</label>
            <input value={schema} list="copy-schemas" onChange={(e) => setSchema(e.target.value)} disabled={r.state === "running"} />
            <datalist id="copy-schemas">{schemas.map((s) => <option key={s} value={s} />)}</datalist>
          </>
        )}
        <label>New table name</label>
        <input value={name} onChange={(e) => setName(e.target.value)} disabled={r.state === "running"} />
        <label />
        <div className="radio-col">
          <label className="check"><input type="checkbox" checked={data} onChange={(e) => setData(e.target.checked)} /> Copy data (rows)</label>
          <label className="check"><input type="checkbox" checked={drop} onChange={(e) => setDrop(e.target.checked)} /> Drop the target table first if it exists</label>
        </div>
      </div>
      {loadError && <pre className="test-result fail">{loadError}</pre>}
      {crossType && (
        <p className="hint">
          {driverInfo(conn.driver).label} → {driverInfo(tc.driver).label}: column types are converted. Columns, defaults that translate, auto-increment and the primary key are copied; other indexes and foreign keys are not.
        </p>
      )}
      {sameTable && <p className="hint error-text">Pick another name or destination: this is the source table itself.</p>}
      <ProgressView r={r} doneText={`Copied to ${name}`} />
      <div className="modal-actions">
        <div className="spacer" />
        {r.state === "running" ? (
          <button className="btn" onClick={r.cancel}>Stop</button>
        ) : (
          <>
            <button className="btn" onClick={onClose}>Close</button>
            <button className="btn primary" onClick={start} disabled={sameTable || !name.trim() || (tc.driver !== "sqlite" && !targetDb)}>
              Copy
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
