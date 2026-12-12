import { useEffect, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type { ConnectionConfig, DbObject, Tab } from "./types";
import { api, errorText } from "./api";
import { Sidebar, type Refresh } from "./components/Sidebar";
import { CopyTableDialog, DumpDialog, ExecuteFileDialog } from "./components/ToolDialogs";
import { CreateDatabaseDialog, DropDatabaseDialog } from "./components/CreateDatabaseDialog";
import { ConnectionDialog, emptyConnection } from "./components/ConnectionDialog";
import { QueryTab } from "./components/QueryTab";
import { TableTab } from "./components/TableTab";
import { DesignTab } from "./components/DesignTab";
import { driverInfo } from "./dialect";
import "./styles.css";

let tabSeq = 0;
const newId = () => `tab${++tabSeq}`;

export default function App() {
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ConnectionConfig | null>(null);
  const [sidebarW, setSidebarW] = useState(260);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [folders, setFolders] = useState<string[]>([]);
  const [storeInfo, setStoreInfo] = useState<{ path: string; portable: boolean } | null>(null);
  const [tool, setTool] = useState<React.ReactNode>(null);
  const [refreshSignal, setRefreshSignal] = useState<{ connId: string; db: string; n: number } | null>(null);

  const reload = () =>
    Promise.all([api.listConnections(), api.listFolders()])
      .then(([c, f]) => {
        setConnections(c);
        setFolders(f);
      })
      .catch((e) => setLoadError(errorText(e)));

  useEffect(() => {
    api.storeInfo().then(setStoreInfo).catch(() => {});
  }, []);

  const closeTool = () => setTool(null);
  const executeFile = (c: ConnectionConfig, db: string | undefined, refresh: Refresh) =>
    setTool(<ExecuteFileDialog conn={c} database={db} onClose={closeTool} onDone={refresh} />);
  const dump = (c: ConnectionConfig, db: string, objects: DbObject[]) =>
    setTool(<DumpDialog conn={c} database={db} objects={objects} onClose={closeTool} />);
  const copyTable = (c: ConnectionConfig, db: string, o: DbObject) =>
    setTool(
      <CopyTableDialog
        conn={c}
        database={db}
        object={o}
        connections={connections}
        onClose={closeTool}
        onDone={(t, tdb) => setRefreshSignal((s) => ({ connId: t.id, db: tdb, n: (s?.n ?? 0) + 1 }))}
      />,
    );

  useEffect(() => {
    reload();
  }, []);

  const addTab = (tab: Tab) => {
    setTabs((t) => [...t, tab]);
    setActiveId(tab.id);
  };

  const newQuery = (c?: ConnectionConfig, database?: string, sql?: string) => {
    const n = tabs.filter((t) => t.kind === "query").length + 1;
    addTab({
      id: newId(),
      kind: "query",
      title: c ? `${database ?? c.name} · Query ${n}` : `Query ${n}`,
      connId: c?.id ?? connections[0]?.id,
      database,
      initialSql: sql,
    });
  };

  const openTable = (c: ConnectionConfig, database: string, o: DbObject) => {
    const existing = tabs.find(
      (t) => t.kind === "table" && t.connId === c.id && t.database === database && t.schema === o.schema && t.table === o.name,
    );
    if (existing) return setActiveId(existing.id);
    addTab({
      id: newId(),
      kind: "table",
      title: o.name,
      connId: c.id,
      database,
      schema: o.schema,
      table: o.name,
      objectType: o.type,
    });
  };

  /** Opens the table designer; `table` null designs a new table. */
  const openDesign = (c: ConnectionConfig, database: string, schema: string | null, table: string | null) => {
    if (table !== null) {
      const existing = tabs.find((t) => t.kind === "design" && t.connId === c.id && t.database === database && t.schema === schema && t.table === table);
      if (existing) return setActiveId(existing.id);
    }
    addTab({ id: newId(), kind: "design", title: table ?? "New table", connId: c.id, database, schema, table });
  };

  const closeTab = async (id: string) => {
    const tab = tabs.find((t) => t.id === id);
    if ((tab?.kind === "design" || tab?.kind === "table") && tab.dirty) {
      const what = tab.kind === "design" ? "design changes" : "row edits";
      const ok = await ask(`“${tab.title}” has unsaved ${what}. Close it and discard them?`, { title: "Unsaved changes", kind: "warning" });
      if (!ok) return;
    }
    setTabs((ts) => {
      const i = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      if (id === activeId) setActiveId(next[Math.min(i, next.length - 1)]?.id ?? null);
      return next;
    });
  };

  const deleteConnection = async (c: ConnectionConfig) => {
    if (!(await ask(`Delete the connection "${c.name}"? The database itself is not touched.`, { title: "Delete connection", kind: "warning" }))) return;
    await api.deleteConnection(c.id);
    setTabs((ts) => ts.filter((t) => t.kind !== "table" || t.connId !== c.id));
    reload();
  };

  // Global shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "t") {
        e.preventDefault();
        newQuery(connections.find((c) => c.id === (tabs.find((t) => t.id === activeId)?.connId)));
      } else if (mod && e.key.toLowerCase() === "w" && activeId) {
        e.preventDefault();
        closeTab(activeId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const onMove = (ev: MouseEvent) => setSidebarW(Math.max(180, Math.min(600, ev.clientX)));
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">◆</span> EverySQL
        </div>
        <button className="btn" onClick={() => setDialog(emptyConnection())}>＋ Connection</button>
        <button className="btn" onClick={() => newQuery()} title="New query (Ctrl+T)">New query</button>
        <div className="spacer" />
        {loadError && <span className="error-text small">{loadError}</span>}
        {storeInfo && (
          <span className="muted small store-info" title={storeInfo.path}>
            {storeInfo.portable ? "Portable" : "Profiles"}: {storeInfo.path.split(/[\\/]/).pop()}
          </span>
        )}
      </header>

      <div className="main">
        <div style={{ width: sidebarW }} className="sidebar-wrap">
          <Sidebar
            connections={connections}
            folders={folders}
            refreshSignal={refreshSignal}
            onChanged={reload}
            onExecuteFile={executeFile}
            onDump={dump}
            onCopyTable={copyTable}
            onDropDatabase={(c, db, dropped) =>
              setTool(
                <DropDatabaseDialog
                  conn={c}
                  database={db}
                  onClose={closeTool}
                  onDropped={() => {
                    closeTool();
                    // Table tabs of a dropped database can't work any more.
                    setTabs((ts) => ts.filter((t) => !(t.kind === "table" && t.connId === c.id && t.database === db)));
                    dropped();
                  }}
                />,
              )
            }
            onCreateDatabase={(c, created) =>
              setTool(
                <CreateDatabaseDialog
                  conn={c}
                  onClose={closeTool}
                  onCreated={(name) => {
                    closeTool();
                    created(name);
                  }}
                />,
              )
            }
            onNewConnection={(folder) => setDialog({ ...emptyConnection(), folder })}
            onEdit={(c) => setDialog(c)}
            onDelete={deleteConnection}
            onOpenTable={openTable}
            onDesignTable={openDesign}
            onNewQuery={newQuery}
          />
        </div>
        <div className="vsplitter" onMouseDown={startResize} />

        <div className="workspace">
          {tabs.length > 0 && (
            <div className="tabbar">
              {tabs.map((t) => {
                const conn = connections.find((c) => c.id === t.connId);
                return (
                  <div
                    key={t.id}
                    className={"tab" + (t.id === activeId ? " active" : "")}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeTab(t.id);
                      } else setActiveId(t.id);
                    }}
                    title={t.title}
                  >
                    <span className="tab-icon" style={{ color: conn ? driverInfo(conn.driver).color : undefined }}>
                      {t.kind === "query" ? "⌨" : t.kind === "design" ? "✎" : t.objectType === "view" ? "◫" : "▦"}
                    </span>
                    <span className="tab-title">
                      {t.kind !== "query" && t.dirty ? "• " : ""}
                      {t.title}
                      {t.kind === "design" && <span className="muted"> (design)</span>}
                    </span>
                    <button
                      className="tab-close"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => closeTab(t.id)}
                      title="Close (Ctrl+W)"
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="tab-content">
            {tabs.length === 0 && <Welcome hasConnections={connections.length > 0} onNew={() => setDialog(emptyConnection())} onQuery={() => newQuery()} />}
            {tabs.map((t) => (
              <div key={t.id} className="tab-pane" style={{ display: t.id === activeId ? "flex" : "none" }}>
                {t.kind === "query" ? (
                  <QueryTab
                    connections={connections}
                    connId={t.connId}
                    database={t.database}
                    initialSql={t.initialSql}
                    filePath={t.filePath}
                    onTitle={(title) => setTabs((ts) => ts.map((x) => (x.id === t.id ? { ...x, title } : x)))}
                  />
                ) : t.kind === "design" ? (
                  (() => {
                    const conn = connections.find((c) => c.id === t.connId);
                    return conn ? (
                      <DesignTab
                        conn={conn}
                        database={t.database}
                        schema={t.schema}
                        table={t.table}
                        active={t.id === activeId}
                        onDirty={(dirty) => setTabs((ts) => ts.map((x) => (x.id === t.id && x.kind === "design" && x.dirty !== dirty ? { ...x, dirty } : x)))}
                        onSaved={(name) => {
                          setTabs((ts) =>
                            ts.map((x) => (x.id === t.id && x.kind === "design" ? { ...x, table: name, title: name } : x)),
                          );
                          setRefreshSignal((s) => ({ connId: conn.id, db: t.database, n: (s?.n ?? 0) + 1 }));
                        }}
                        onOpenQuery={(sql) => newQuery(conn, t.database, sql)}
                      />
                    ) : null;
                  })()
                ) : (
                  (() => {
                    const conn = connections.find((c) => c.id === t.connId);
                    return conn ? (
                      <TableTab
                        conn={conn}
                        database={t.database}
                        schema={t.schema}
                        table={t.table}
                        objectType={t.objectType}
                        onOpenQuery={(sql) => newQuery(conn, t.database, sql)}
                        onDesign={() => openDesign(conn, t.database, t.schema, t.table)}
                        onDirty={(dirty) => setTabs((ts) => ts.map((x) => (x.id === t.id && x.kind === "table" && !!x.dirty !== dirty ? { ...x, dirty } : x)))}
                      />
                    ) : null;
                  })()
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {tool}
      {dialog && (
        <ConnectionDialog
          initial={dialog}
          folders={folders}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

function Welcome({ hasConnections, onNew, onQuery }: { hasConnections: boolean; onNew: () => void; onQuery: () => void }) {
  return (
    <div className="welcome">
      <div className="welcome-logo">◆</div>
      <h1>EverySQL</h1>
      <p className="muted">MySQL · MariaDB · PostgreSQL · SQL Server · Oracle · SQLite</p>
      <div className="welcome-actions">
        <button className="btn primary" onClick={onNew}>＋ New connection</button>
        {hasConnections && <button className="btn" onClick={onQuery}>New query</button>}
      </div>
      <ul className="shortcuts muted small">
        <li><kbd>Ctrl</kbd>+<kbd>Enter</kbd> run query (or selection)</li>
        <li><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> run as one statement</li>
        <li><kbd>Ctrl</kbd>+<kbd>T</kbd> new query · <kbd>Ctrl</kbd>+<kbd>W</kbd> close tab</li>
        <li>Double-click a table to browse and edit its data</li>
      </ul>
    </div>
  );
}
