import { useCommands } from "../commands";
import { useEffect, useMemo, useRef, useState } from "react";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { keymap } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { sql as sqlLang, MySQL, MariaSQL, PostgreSQL, MSSQL, PLSQL, SQLite, StandardSQL } from "@codemirror/lang-sql";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, Driver, QueryResult } from "../types";
import { api, errorText, listDatabases, listObjects } from "../api";
import { databaseLabel } from "../dialect";
import { ResultsPanel } from "./ResultsPanel";
import { useDarkMode } from "../theme";
import { getSettings, useSettings } from "../settings";

const DIALECTS = { mysql: MySQL, mariadb: MariaSQL, postgres: PostgreSQL, mssql: MSSQL, oracle: PLSQL, sqlite: SQLite };

interface Props {
  connections: ConnectionConfig[];
  connId?: string;
  database?: string;
  initialSql?: string;
  filePath?: string;
  /** The visible tab: only it answers the menu bar. */
  active?: boolean;
  onTitle: (title: string) => void;
}

export function QueryTab(props: Props) {
  const { connections } = props;
  const [connId, setConnId] = useState(props.connId ?? connections[0]?.id ?? "");
  const [database, setDatabase] = useState(props.database ?? "");
  const [databases, setDatabases] = useState<string[]>([]);
  const [sql, setSql] = useState(props.initialSql ?? "");
  const [filePath, setFilePath] = useState(props.filePath);
  const [results, setResults] = useState<QueryResult[] | null>(null);
  const [running, setRunning] = useState(false);
  const [completion, setCompletion] = useState<Record<string, string[]>>({});
  const [editorPct, setEditorPct] = useState(45);
  const editorRef = useRef<ReactCodeMirrorRef>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dark = useDarkMode();
  const { editorFontSize } = useSettings();

  const conn = connections.find((c) => c.id === connId);
  const driver: Driver | undefined = conn?.driver;

  // Database list for the selected connection.
  useEffect(() => {
    setDatabases([]);
    if (!conn) return;
    let cancelled = false;
    listDatabases(conn.id, conn.driver)
      .then((dbs) => {
        if (cancelled) return;
        setDatabases(dbs);
        setDatabase((cur) => {
          if (cur && dbs.includes(cur)) return cur;
          if (conn.driver === "sqlite") return "main";
          if (conn.database && dbs.includes(conn.database)) return conn.database;
          if (conn.driver === "oracle") return dbs.find((d) => d === conn.user.toUpperCase()) ?? "";
          return "";
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [connId, conn?.driver]); // eslint-disable-line react-hooks/exhaustive-deps

  // Table names for autocompletion.
  useEffect(() => {
    setCompletion({});
    if (!conn || !database) return;
    let cancelled = false;
    listObjects(conn.id, conn.driver, database)
      .then((objs) => {
        if (cancelled) return;
        const schema: Record<string, string[]> = {};
        for (const o of objs) schema[o.name] = [];
        setCompletion(schema);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [connId, database]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (single: boolean) => {
    if (!conn || running) return;
    const view = editorRef.current?.view;
    let text = sql;
    if (view) {
      const { from, to } = view.state.selection.main;
      if (from !== to) text = view.state.sliceDoc(from, to);
    }
    if (!text.trim()) return;
    setRunning(true);
    try {
      // Postgres/SQL Server need the session on that database; for MySQL and
      // Oracle the database picks the session's default schema.
      const db = conn.driver === "sqlite" ? undefined : database || undefined;
      setResults(await api.execute(conn.id, db, text, { split: !single, maxRows: getSettings().queryMaxRows }));
    } catch (e) {
      setResults([{ sql: text, columns: [], rows: [], rowsAffected: null, truncated: false, elapsedMs: 0, error: errorText(e) }]);
    } finally {
      setRunning(false);
    }
  };

  const openFile = async () => {
    const path = await open({ filters: [{ name: "SQL", extensions: ["sql", "txt"] }, { name: "All files", extensions: ["*"] }] });
    if (typeof path !== "string") return;
    try {
      setSql(await api.readTextFile(path));
      setFilePath(path);
      props.onTitle(baseName(path));
    } catch (e) {
      alert(errorText(e));
    }
  };

  const saveFile = async (saveAs = false) => {
    let path = filePath;
    if (!path || saveAs) {
      const p = await save({ defaultPath: "query.sql", filters: [{ name: "SQL", extensions: ["sql"] }] });
      if (!p) return;
      path = p;
    }
    try {
      await api.writeTextFile(path, sql);
      setFilePath(path);
      props.onTitle(baseName(path));
    } catch (e) {
      alert(errorText(e));
    }
  };

  // Keyboard shortcuts read the latest state through a ref.
  const actions = useRef({ run, saveFile, openFile });
  actions.current = { run, saveFile, openFile };
  useCommands(props.active ?? true, () => ({
    save: () => saveFile(),
    saveAs: () => saveFile(true),
    openFile,
    ...(conn && !running ? { runQuery: () => run(false) } : {}),
  }));

  const extensions = useMemo(
    () => [
      sqlLang({ dialect: driver ? DIALECTS[driver] : StandardSQL, schema: completion, upperCaseKeywords: true }),
      Prec.highest(
        keymap.of([
          { key: "Mod-Enter", run: () => (actions.current.run(false), true) },
          { key: "Shift-Mod-Enter", run: () => (actions.current.run(true), true) },
          { key: "F5", run: () => (actions.current.run(false), true) },
          { key: "Mod-s", run: () => (actions.current.saveFile(), true) },
          { key: "Mod-o", run: () => (actions.current.openFile(), true) },
        ]),
      ),
    ],
    [driver, completion],
  );

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const body = bodyRef.current;
    if (!body) return;
    const rect = body.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      setEditorPct(Math.max(15, Math.min(85, pct)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div className="query-tab">
      <div className="toolbar">
        <select value={connId} onChange={(e) => { setConnId(e.target.value); setDatabase(""); }} title="Connection">
          {!conn && <option value="">— connection —</option>}
          {connections.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        {driver && driver !== "sqlite" && (
          <select value={database} onChange={(e) => setDatabase(e.target.value)} title={databaseLabel(driver)}>
            <option value="">— {databaseLabel(driver).toLowerCase()} —</option>
            {databases.map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
        )}
        <button className="btn primary" onClick={() => run(false)} disabled={!conn || running} title="Run (Ctrl+Enter). Runs the selection if there is one.">
          ▶ Run
        </button>
        <button className="btn" onClick={() => run(true)} disabled={!conn || running} title="Send the text as one statement, e.g. a procedure body (Ctrl+Shift+Enter)">
          Run as one
        </button>
        <div className="sep" />
        <button className="btn" onClick={openFile} title="Open .sql file (Ctrl+O)">Open</button>
        <button className="btn" onClick={() => saveFile()} title="Save (Ctrl+S)">Save</button>
        <button className="btn" onClick={() => saveFile(true)}>Save as</button>
        <div className="spacer" />
        {filePath && <span className="muted small ellipsis" title={filePath}>{filePath}</span>}
      </div>
      <div className="query-body" ref={bodyRef}>
        <div className="editor" style={{ height: `${editorPct}%` }}>
          <CodeMirror
            ref={editorRef}
            style={{ fontSize: editorFontSize, height: "100%" }}
            value={sql}
            onChange={setSql}
            height="100%"
            theme={dark ? "dark" : "light"}
            extensions={extensions}
            placeholder={conn ? "Write SQL here…" : "Create a connection first, then write SQL here…"}
            basicSetup={{ highlightActiveLine: true, foldGutter: false }}
          />
        </div>
        <div className="splitter" onMouseDown={startDrag} />
        <div className="results-wrap">
          <ResultsPanel results={results} running={running} />
        </div>
      </div>
    </div>
  );
}

function baseName(p: string) {
  return p.split(/[\\/]/).pop() ?? p;
}

