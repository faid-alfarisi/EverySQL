import { useEffect, useState } from "react";
import appIcon from "../src-tauri/icons/128x128@2x.png";
import { ask, message, open as openDialog } from "@tauri-apps/plugin-dialog";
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
import { getCurrentWindow } from "@tauri-apps/api/window";
import { MenuBar, editCommand, type MenuEntry, type TopMenu } from "./components/MenuBar";
import { AboutDialog } from "./components/AboutDialog";
import { DEFAULT_SETTINGS, SIDEBAR_MAX, SIDEBAR_MIN, getSettings, saveSettings } from "./settings";
import { ExportConnectionsDialog, SettingsDialog, importConnectionsFromFile } from "./components/SettingsDialog";
import { availableCommands, runCommand } from "./commands";
import "./styles.css";

let tabSeq = 0;
const newId = () => `tab${++tabSeq}`;

export default function App() {
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ConnectionConfig | null>(null);
  const [sidebarW, setSidebarW] = useState(() => getSettings().sidebarWidth);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [folders, setFolders] = useState<string[]>([]);
  const [storeInfo, setStoreInfo] = useState<{ path: string; portableFolder: string | null; program: string } | null>(null);
  const [tool, setTool] = useState<React.ReactNode>(null);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [about, setAbout] = useState<false | "about" | "check">(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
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
      } else if (e.key === "F5" && !mod) {
        // Refresh the active tab instead of reloading the whole app.
        e.preventDefault();
        runCommand("refresh");
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "o" && !e.defaultPrevented) {
        e.preventDefault();
        openSqlFile();
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "s" && !e.defaultPrevented) {
        if (runCommand("save")) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const activeTab = tabs.find((t) => t.id === activeId);
  const activeConn = connections.find((c) => c.id === activeTab?.connId);

  /** Opens a .sql file in a new query tab, on the active tab's connection and database. */
  const openSqlFile = async () => {
    const path = await openDialog({ filters: [{ name: "SQL", extensions: ["sql", "txt"] }, { name: "All files", extensions: ["*"] }] });
    if (typeof path !== "string") return;
    try {
      const sql = await api.readTextFile(path);
      addTab({
        id: newId(),
        kind: "query",
        title: path.split(/[\\/]/).pop() ?? path,
        connId: activeConn?.id ?? connections[0]?.id,
        database: activeTab && "database" in activeTab ? activeTab.database : undefined,
        initialSql: sql,
        filePath: path,
      });
    } catch (e) {
      await message(errorText(e), { title: "Could not open file", kind: "error" });
    }
  };

  const importConnections = async () => {
    const r = await importConnectionsFromFile();
    if (!r) return;
    if (r.ok) reload();
    await message(r.text, { title: "Import connections", kind: r.ok ? "info" : "error" });
  };

  const closeAllTabs = async () => {
    const dirty = tabs.filter((t) => t.kind !== "query" && t.dirty);
    if (dirty.length && !(await ask(`${dirty.length} tab(s) have unsaved changes. Close all and discard them?`, { title: "Unsaved changes", kind: "warning" }))) return;
    setTabs([]);
    setActiveId(null);
  };

  const exit = async () => {
    const dirty = tabs.filter((t) => t.kind !== "query" && t.dirty);
    if (dirty.length && !(await ask(`${dirty.length} tab(s) have unsaved changes. Exit and discard them?`, { title: "Unsaved changes", kind: "warning" }))) return;
    getCurrentWindow().close().catch(() => {});
  };

  const menus: TopMenu[] = [
    {
      title: "File",
      items: () => {
        const cmd = availableCommands();
        return [
          { label: "New Connection…", run: () => setDialog(emptyConnection()) },
          { label: "New Query", shortcut: "Ctrl+T", run: () => newQuery(activeConn, activeTab && "database" in activeTab ? activeTab.database : undefined) },
          { separator: true },
          { label: "Open SQL File…", shortcut: "Ctrl+O", run: openSqlFile },
          { label: "Save", shortcut: "Ctrl+S", run: cmd.save },
          { label: "Save As…", run: cmd.saveAs },
          { separator: true },
          { label: "Import Connections…", run: importConnections },
          { label: "Export Connections…", run: connections.length ? () => setExportOpen(true) : undefined },
          { separator: true },
          { label: "Close Tab", shortcut: "Ctrl+W", run: activeId ? () => closeTab(activeId) : undefined },
          { label: "Close All Tabs", run: tabs.length ? closeAllTabs : undefined },
          { separator: true },
          { label: "Exit", run: exit },
        ];
      },
    },
    {
      title: "Edit",
      items: () => {
        const cmd = availableCommands();
        return [
          { label: "Undo", shortcut: "Ctrl+Z", run: () => editCommand("z") },
          { label: "Redo", shortcut: "Ctrl+Y", run: () => editCommand("y") },
          { separator: true },
          { label: "Cut", shortcut: "Ctrl+X", run: () => editCommand("x") },
          { label: "Copy", shortcut: "Ctrl+C", run: () => editCommand("c") },
          { label: "Paste", shortcut: "Ctrl+V", run: () => editCommand("v") },
          { label: "Select All", shortcut: "Ctrl+A", run: () => editCommand("a") },
          { separator: true },
          { label: "Add Row", run: cmd.addRow },
          { label: "Delete Rows", shortcut: "Shift+Del", run: cmd.deleteRows },
          { label: "Save Row", shortcut: "Ctrl+S", run: cmd.postRow },
          { label: "Discard Row Changes", shortcut: "Esc", run: cmd.discardRow },
          { separator: true },
          { label: "Set to NULL", run: cmd.setNull },
          { label: "Set to Empty String", run: cmd.setEmpty },
          { label: "Set to DEFAULT", run: cmd.setDefault },
          { label: "Generate Random UUID", run: cmd.generateUuid },
          { label: "Pick Date / Time…", shortcut: "F4", run: cmd.pickDate },
        ];
      },
    },
    {
      title: "View",
      items: () => {
        const cmd = availableCommands();
        return [
          { label: "Sidebar", checked: !sidebarHidden, run: () => setSidebarHidden((v) => !v) },
          { label: "Cell Editor", run: cmd.cellEditor },
          { label: "Filter & Sort", run: cmd.filterSort },
          { separator: true },
          { label: "Refresh", shortcut: "F5", run: cmd.refresh },
        ];
      },
    },
    {
      title: "Tools",
      items: () => {
        const cmd = availableCommands();
        const db = activeTab && "database" in activeTab ? activeTab.database : undefined;
        return [
          {
            label: "Execute SQL File…",
            run: activeConn
              ? () => executeFile(activeConn, db, () => db && setRefreshSignal((s) => ({ connId: activeConn.id, db, n: (s?.n ?? 0) + 1 })))
              : undefined,
          },
          { label: "Design Table", run: cmd.designTable },
          { separator: true },
          { label: "Run Query", shortcut: "Ctrl+Enter", run: cmd.runQuery },
          { separator: true },
          { label: "Settings…", run: () => setSettingsOpen(true) },
        ];
      },
    },
    {
      title: "Window",
      items: (): MenuEntry[] => [
        ...tabs.map((t) => ({
          label: (t.kind !== "query" && t.dirty ? "• " : "") + t.title + (t.kind === "design" ? " (design)" : ""),
          checked: t.id === activeId,
          run: () => setActiveId(t.id),
        })),
        ...(tabs.length ? [{ separator: true }] : [{ label: "No open tabs" }]),
        ...(tabs.length ? [{ label: "Close All Tabs", run: closeAllTabs }] : []),
      ],
    },
    {
      title: "Help",
      items: () => [
        { label: "Check for Updates…", run: () => setAbout("check") },
        { separator: true },
        { label: "About EverySQL", run: () => setAbout("about") },
      ],
    },
  ];

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    let width = sidebarW;
    const onMove = (ev: MouseEvent) => {
      width = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, ev.clientX));
      setSidebarW(width);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      saveSidebarWidth(width);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  /** Kept in the data file with the other settings. */
  function saveSidebarWidth(width: number) {
    if (width !== getSettings().sidebarWidth) saveSettings({ ...getSettings(), sidebarWidth: width }).catch(() => {});
  }

  return (
    <div className="app">
      <header className="topbar">
        <MenuBar menus={menus} />
        <div className="spacer" />
        {loadError && <span className="error-text small">{loadError}</span>}
        {storeInfo?.portableFolder && (
          <button
            type="button"
            className="muted small store-info"
            title={`${storeInfo.program}\nClick to show it in its folder`}
            onClick={() => api.showProgram().catch((e) => setLoadError(errorText(e)))}
          >
            Portable · {storeInfo.portableFolder}
          </button>
        )}
      </header>

      <div className="main">
        <div style={{ width: sidebarW, display: sidebarHidden ? "none" : undefined }} className="sidebar-wrap">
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
        {!sidebarHidden && (
          <div
            className="vsplitter"
            title="Drag to resize · double-click to reset"
            onMouseDown={startResize}
            onDoubleClick={() => {
              setSidebarW(DEFAULT_SETTINGS.sidebarWidth);
              saveSidebarWidth(DEFAULT_SETTINGS.sidebarWidth);
            }}
          />
        )}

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
                    active={t.id === activeId}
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
                        active={t.id === activeId}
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
      {about && <AboutDialog checkNow={about === "check"} onClose={() => setAbout(false)} />}
      {settingsOpen && <SettingsDialog storePath={storeInfo?.path} onClose={() => setSettingsOpen(false)} />}
      {exportOpen && <ExportConnectionsDialog connections={connections} onClose={() => setExportOpen(false)} />}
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
      <img className="welcome-logo" src={appIcon} alt="EverySQL" />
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
