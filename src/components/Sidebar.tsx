import { useEffect, useRef, useState } from "react";
import type { ConnectionConfig, DbObject, DbRoutine, Driver } from "../types";
import { DriverIcon, NodeIcon } from "./DriverIcon";
import { api, errorText, listDatabases, listObjects, listRoutines, queryOne, routineDefinition } from "../api";
import { ask } from "@tauri-apps/plugin-dialog";
import { hasSchemas, qualifiedName, renameTableSql, selectPageSql, sessionDb, truncateTableSql } from "../dialect";
import { useContextMenu } from "./ContextMenu";
import { PromptDialog } from "./PromptDialog";

interface Load<T> {
  loading?: boolean;
  data?: T;
  error?: string;
}

/** Called after an action that changes a database's objects, to reload them. */
export type Refresh = () => void;

interface Props {
  connections: ConnectionConfig[];
  folders: string[];
  /** Reload a database's objects if it is loaded (after a copy into it). */
  refreshSignal?: { connId: string; db: string; n: number } | null;
  onChanged: () => void;
  onNewConnection: (folder: string) => void;
  onEdit: (c: ConnectionConfig) => void;
  onDelete: (c: ConnectionConfig) => void;
  onOpenTable: (c: ConnectionConfig, db: string, obj: DbObject) => void;
  /** `table` null = design a new table. */
  onDesignTable: (c: ConnectionConfig, db: string, schema: string | null, table: string | null) => void;
  onNewQuery: (c: ConnectionConfig, db?: string, sql?: string) => void;
  onExecuteFile: (c: ConnectionConfig, db: string | undefined, refresh: Refresh) => void;
  onDump: (c: ConnectionConfig, db: string, objects: DbObject[], all: DbObject[]) => void;
  onCopyTable: (c: ConnectionConfig, db: string, obj: DbObject) => void;
  /** `created` is called with the new database's name once it exists. */
  onCreateDatabase: (c: ConnectionConfig, created: (name: string) => void) => void;
  onDropDatabase: (c: ConnectionConfig, db: string, dropped: () => void) => void;
}

const COLLAPSED_KEY = "everysql.collapsedFolders";
/** Schemas holding any table, view or routine, in order. */
const schemasOf = (list: { schema: string | null }[], rl: { schema: string | null }[]) =>
  [...new Set([...list, ...rl].map((o) => o.schema ?? ""))].sort((a, b) => a.localeCompare(b));

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

type Prompt = { title: string; label: string; initial?: string; hint?: string; suggestions?: string[]; ok: (v: string) => void };

export function Sidebar(props: Props) {
  const { connections, folders, onChanged, onEdit, onDelete, onOpenTable, onNewQuery } = props;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]"));
    } catch {
      return new Set();
    }
  });
  const [dbs, setDbs] = useState<Record<string, Load<string[]>>>({});
  const [objs, setObjs] = useState<Record<string, Load<DbObject[]>>>({});
  /** Functions and procedures per `conn:db`, loaded with the objects (only read while those are loaded). */
  const [routines, setRoutines] = useState<Record<string, DbRoutine[]>>({});
  const [selected, setSelected] = useState<string | null>(null);
  /** Schemas that have been opened (shown green), keyed like `s:conn:db:schema`. */
  const [openedSchemas, setOpenedSchemas] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const filterRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const menu = useContextMenu();

  useEffect(() => {
    const sig = props.refreshSignal;
    if (!sig) return;
    const c = connections.find((x) => x.id === sig.connId);
    if (c && objs[`${c.id}:${sig.db}`]) loadObjs(c, sig.db);
  }, [props.refreshSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (key: string, open?: boolean) =>
    setExpanded((s) => {
      const n = new Set(s);
      const want = open ?? !n.has(key);
      if (want) n.add(key);
      else n.delete(key);
      return n;
    });

  const toggleFolder = (path: string) =>
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...n]));
      return n;
    });

  const run = (p: Promise<unknown>) =>
    p.then(onChanged).catch((e) => alert(errorText(e)));

  // ---------- loading ----------

  /** Load attempts per key; a cancel bumps it so the late result is ignored. */
  const attempts = useRef<Record<string, number>>({});
  const nextAttempt = (key: string) => (attempts.current[key] = (attempts.current[key] ?? 0) + 1);

  const loadDbs = async (c: ConnectionConfig) => {
    const n = nextAttempt(c.id);
    setDbs((m) => ({ ...m, [c.id]: { loading: true } }));
    try {
      const list = await listDatabases(c.id, c.driver);
      if (attempts.current[c.id] !== n) return;
      setDbs((m) => ({ ...m, [c.id]: { data: list } }));
      if (list.length === 1) {
        toggle(`d:${c.id}:${list[0]}`, true);
        loadObjs(c, list[0]);
      }
    } catch (e) {
      if (attempts.current[c.id] !== n) return;
      setDbs((m) => ({ ...m, [c.id]: { error: errorText(e) } }));
    }
  };

  const loadObjs = async (c: ConnectionConfig, db: string) => {
    const key = `${c.id}:${db}`;
    const n = nextAttempt(key);
    setObjs((m) => ({ ...m, [key]: { loading: true } }));
    try {
      // A failure to list routines (e.g. no permission) shouldn't hide the tables.
      const [list, rl] = await Promise.all([listObjects(c.id, c.driver, db), listRoutines(c.id, c.driver, db).catch(() => [] as DbRoutine[])]);
      if (attempts.current[key] !== n) return;
      setRoutines((m) => ({ ...m, [key]: rl }));
      setObjs((m) => ({ ...m, [key]: { data: list } }));
      if (hasSchemas(c.driver)) {
        const schemas = schemasOf(list, rl);
        const def = c.driver === "postgres" ? "public" : "dbo";
        const open = schemas.includes(def) ? def : schemas.length === 1 ? schemas[0] : null;
        if (open !== null) {
          toggle(`s:${c.id}:${db}:${open}`, true);
          setOpenedSchemas((s) => new Set(s).add(`s:${c.id}:${db}:${open}`));
        }
      }
    } catch (e) {
      if (attempts.current[key] !== n) return;
      setObjs((m) => ({ ...m, [key]: { error: errorText(e) } }));
    }
  };

  /** Stop a connect that is taking too long, leaving the connection closed. */
  const cancelConnect = (c: ConnectionConfig) => {
    nextAttempt(c.id);
    api.cancelConnect(c.id).catch(() => {});
    setDbs((m) => ({ ...m, [c.id]: {} }));
    toggle(`c:${c.id}`, false);
  };

  /** Same for opening a database (it gets a session of its own). */
  const cancelOpenDatabase = (c: ConnectionConfig, db: string) => {
    nextAttempt(`${c.id}:${db}`);
    api.cancelConnect(c.id).catch(() => {});
    closeDatabase(c, db);
  };

  /** Double-click or arrow: expand/collapse, connecting first if needed. */
  const openConnection = (c: ConnectionConfig) => {
    const key = `c:${c.id}`;
    setSelected(key);
    const opening = !expanded.has(key);
    toggle(key);
    if (opening && !dbs[c.id]?.data) loadDbs(c);
  };

  const openDatabase = (c: ConnectionConfig, db: string) => {
    const key = `d:${c.id}:${db}`;
    setSelected(key);
    const opening = !expanded.has(key);
    toggle(key);
    if (opening && !objs[`${c.id}:${db}`]?.data) loadObjs(c, db);
  };

  const openSchema = (skey: string) => {
    setSelected(skey);
    toggle(skey);
    setOpenedSchemas((s) => new Set(s).add(skey));
  };

  /** Close a database: collapse it and forget its objects, so it shows gray again. */
  const closeDatabase = (c: ConnectionConfig, db: string) => {
    setObjs((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== `${c.id}:${db}`)));
    const inDb = (k: string) => k === `d:${c.id}:${db}` || k.startsWith(`s:${c.id}:${db}:`) || k.startsWith(`g:${c.id}:${db}:`);
    setExpanded((s) => new Set([...s].filter((k) => !inDb(k))));
    setOpenedSchemas((s) => new Set([...s].filter((k) => !inDb(k))));
  };

  const disconnect = async (c: ConnectionConfig) => {
    await api.disconnect(c.id).catch(() => {});
    setOpenedSchemas((s) => new Set([...s].filter((k) => !k.startsWith(`s:${c.id}:`))));
    setExpanded((s) => new Set([...s].filter((k) => !k.includes(`:${c.id}`))));
    setDbs((m) => ({ ...m, [c.id]: {} }));
    setObjs((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(c.id + ":"))));
  };

  const refreshConnection = (c: ConnectionConfig) => {
    setObjs((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(c.id + ":"))));
    toggle(`c:${c.id}`, true);
    loadDbs(c);
  };

  /** Reload the database list and select the new one. */
  const afterCreate = async (c: ConnectionConfig, name: string) => {
    await loadDbs(c);
    toggle(`c:${c.id}`, true);
    setSelected(`d:${c.id}:${name}`);
  };

  // ---------- folders ----------

  const newFolder = (parent: string) =>
    setPrompt({
      title: "New folder",
      label: parent ? `Folder name (inside “${parent}”)` : "Folder name",
      hint: "Use / to nest, e.g. Clients/Acme",
      ok: (name) => name && run(api.createFolder(parent ? `${parent}/${name}` : name)),
    });

  const renameFolder = (path: string) =>
    setPrompt({
      title: "Rename folder",
      label: "Name",
      initial: baseOf(path),
      ok: (name) => {
        if (!name || name === baseOf(path)) return;
        const parent = parentOf(path);
        run(api.renameFolder(path, parent ? `${parent}/${name}` : name));
      },
    });

  const moveToFolder = (c: ConnectionConfig) =>
    setPrompt({
      title: `Move “${c.name}”`,
      label: "Folder",
      initial: c.folder,
      suggestions: folders,
      hint: "Pick or type a folder; leave empty for the top level. You can also drag connections onto folders.",
      ok: (folder) => run(api.setFolder([c.id], folder)),
    });

  // Drag and drop: connections and folders onto folders (or the empty area = top level).
  const dragData = (e: React.DragEvent) => {
    const conn = e.dataTransfer.getData("application/x-everysql-conn");
    const folder = e.dataTransfer.getData("application/x-everysql-folder");
    return { conn, folder };
  };
  const dropOn = (target: string) => ({
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(target);
    },
    onDragLeave: () => setDropTarget((t) => (t === target ? null : t)),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(null);
      const { conn, folder } = dragData(e);
      if (conn) run(api.setFolder([conn], target));
      else if (folder && folder !== target && !target.startsWith(folder + "/") && parentOf(folder) !== target) {
        run(api.renameFolder(folder, target ? `${target}/${baseOf(folder)}` : baseOf(folder)));
      }
    },
  });

  const renameTable = (c: ConnectionConfig, db: string, o: DbObject) =>
    setPrompt({
      title: `Rename ${o.type}`,
      label: "New name",
      initial: o.name,
      ok: async (name) => {
        name = name.trim();
        if (!name || name === o.name) return;
        try {
          await queryOne(c.id, sessionDb(c.driver, db), renameTableSql(c.driver, db, o.schema, o.name, name));
          setSelected(`t:${c.id}:${db}:${o.schema ?? ""}:${name}`);
          loadObjs(c, db);
        } catch (e) {
          alert(errorText(e));
        }
      },
    });

  /** Deletes every row and restarts the auto-increment numbering (Navicat's Truncate Table). */
  const truncateTable = async (c: ConnectionConfig, db: string, o: DbObject) => {
    const restarts = c.driver !== "oracle";
    const msg =
      `Delete ALL rows of “${o.name}”?` +
      (restarts ? "\n\nAuto-increment ids start over from 1." : "") +
      "\n\nThis cannot be undone.";
    if (!(await ask(msg, { title: "Truncate table", kind: "warning", okLabel: "Truncate" }))) return;
    const { statements, optional } = truncateTableSql(c.driver, db, o.schema, o.name);
    const sdb = sessionDb(c.driver, db);
    try {
      for (const s of statements) await queryOne(c.id, sdb, s);
      if (optional) await queryOne(c.id, sdb, optional).catch(() => {});
    } catch (e) {
      alert(errorText(e));
    }
  };

  // ---------- search ----------

  const f = filter.trim().toLowerCase();
  const hit = (name: string) => !!f && name.toLowerCase().includes(f);
  /** Loaded tables, views and routines of a database (for search). */
  const objsOf = (c: ConnectionConfig, db: string): { schema: string | null; name: string }[] => {
    const data = objs[`${c.id}:${db}`]?.data;
    return data ? [...data, ...(routines[`${c.id}:${db}`] ?? [])] : [];
  };
  /** While searching: does anything loaded under this node match? */
  const schemaHasHit = (c: ConnectionConfig, db: string, schema: string) =>
    objsOf(c, db).some((o) => (o.schema ?? "") === schema && hit(o.name));
  const dbHasHit = (c: ConnectionConfig, db: string) =>
    objsOf(c, db).some((o) => hit(o.name) || (hasSchemas(c.driver) && hit(o.schema ?? "")));
  const connHasHit = (c: ConnectionConfig) => (dbs[c.id]?.data ?? []).some((db) => hit(db) || dbHasHit(c, db));
  const connVisible = (c: ConnectionConfig) => !f || hit(c.name) || connHasHit(c);
  const folderVisible = (path: string): boolean =>
    !f ||
    hit(baseOf(path)) ||
    connections.some((c) => (c.folder === path || c.folder.startsWith(path + "/")) && connVisible(c)) ||
    folders.some((x) => x.startsWith(path + "/") && hit(baseOf(x)));

  /** Typing while the tree has focus goes to the search box. */
  const treeKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1 && e.key !== " ") {
      e.preventDefault();
      setFilter((x) => x + e.key);
      filterRef.current?.focus();
    } else if (e.key === "Backspace" && filter) {
      e.preventDefault();
      setFilter((x) => x.slice(0, -1));
      filterRef.current?.focus();
    } else if (e.key === "Escape" && filter) {
      setFilter("");
    }
  };

  // ---------- rendering ----------

  /** `all`: the parent itself matched the search, so show everything in it. */
  const renderObjects = (c: ConnectionConfig, db: string, list: DbObject[], schema: string | null, depth: number, all = false) => {
    const inScope = list.filter((o) => (schema === null || o.schema === schema) && (!f || all || hit(o.name)));
    const groups: [string, DbObject[]][] = [
      ["Tables", inScope.filter((o) => o.type === "table")],
      ["Views", inScope.filter((o) => o.type === "view")],
    ];
    const funcs = (routines[`${c.id}:${db}`] ?? []).filter((r) => (schema === null || r.schema === schema) && (!f || all || hit(r.name)));
    const refresh = () => loadObjs(c, db);
    // Tables starts open; Views and Functions start closed. Each remembers being toggled.
    const isOpen = (gkey: string, label: string) => (label === "Tables" ? !expanded.has(gkey + ":closed") : expanded.has(gkey + ":open"));
    const flip = (gkey: string, label: string) => toggle(gkey + (label === "Tables" ? ":closed" : ":open"));
    const fkey = `g:${c.id}:${db}:${schema ?? ""}:Functions`;
    // While searching, open the groups with matches.
    const fOpen = isOpen(fkey, "Functions") || (!!f && funcs.length > 0);
    const functionsGroup =
      c.driver === "sqlite" || (f && !funcs.length) ? null : (
        <div key={fkey}>
          <Row
            depth={depth}
            icon={fOpen ? "▾" : "▸"}
            label="Functions"
            count={funcs.length}
            muted
            onClick={() => flip(fkey, "Functions")}
            onContextMenu={(e) => menu.open(e, [{ label: "Refresh", onClick: refresh }])}
          />
          {fOpen &&
            funcs.map((r) => {
              const key = `r:${c.id}:${db}:${r.schema ?? ""}:${r.name}:${r.id ?? ""}`;
              const show = () =>
                routineDefinition(c.id, c.driver, db, r)
                  .then((sql) => onNewQuery(c, db, sql))
                  .catch((e) => alert(errorText(e)));
              return (
                <Row
                  key={key}
                  depth={depth + 1}
                  icon=""
                  glyph={r.type === "procedure" ? "ⓟ" : "ƒ"}
                  label={r.args !== undefined ? `${r.name}(${r.args})` : r.name}
                  hl={f}
                  selected={selected === key}
                  onClick={() => setSelected(key)}
                  onDoubleClick={show}
                  onContextMenu={(e) =>
                    menu.open(e, [
                      { label: r.type === "procedure" ? "Show procedure" : "Show function", onClick: show },
                      { label: "Refresh", onClick: refresh },
                      { separator: true },
                      { label: "Copy name", onClick: () => navigator.clipboard.writeText(r.name) },
                      { label: "Copy qualified name", onClick: () => navigator.clipboard.writeText(qualifiedName(c.driver, db, r.schema, r.name)) },
                    ])
                  }
                />
              );
            })}
        </div>
      );
    return [...groups.map(([label, items]) => {
      if (f && !items.length) return null;
      const gkey = `g:${c.id}:${db}:${schema ?? ""}:${label}`;
      const open = isOpen(gkey, label) || (!!f && label !== "Tables");
      return (
        <div key={gkey}>
          <Row
            depth={depth}
            icon={open ? "▾" : "▸"}
            label={label}
            count={items.length}
            muted
            onClick={() => flip(gkey, label)}
            onContextMenu={
              label === "Tables"
                ? (e) =>
                    menu.open(e, [
                      { label: "New table…", onClick: () => props.onDesignTable(c, db, schema, null) },
                      { label: "Refresh", onClick: refresh },
                    ])
                : undefined
            }
          />
          {open &&
            items.map((o) => {
              const key = `t:${c.id}:${db}:${o.schema ?? ""}:${o.name}`;
              const sql = selectPageSql(c.driver, qualifiedName(c.driver, db, o.schema, o.name), { limit: 100, offset: 0 });
              return (
                <Row
                  key={key}
                  depth={depth + 1}
                  icon=""
                  glyph={o.type === "view" ? "◫" : "▦"}
                  label={o.name}
                  hl={f}
                  selected={selected === key}
                  onClick={() => setSelected(key)}
                  onDoubleClick={() => onOpenTable(c, db, o)}
                  onContextMenu={(e) =>
                    menu.open(e, [
                      { label: "Open", onClick: () => onOpenTable(c, db, o) },
                      ...(o.type === "table" ? [{ label: "Design table", onClick: () => props.onDesignTable(c, db, o.schema, o.name) }] : []),
                      { label: "Query this " + o.type, onClick: () => onNewQuery(c, db, sql) },
                      { label: "Rename…", onClick: () => renameTable(c, db, o) },
                      ...(o.type === "table" ? [{ label: "Truncate table…", danger: true, onClick: () => truncateTable(c, db, o) }] : []),
                      { separator: true },
                      { label: "Dump SQL file…", onClick: () => props.onDump(c, db, [o], list) },
                      ...(o.type === "table" ? [{ label: "Copy table to…", onClick: () => props.onCopyTable(c, db, o) }] : []),
                      { label: "Refresh", onClick: refresh },
                      { separator: true },
                      { label: "Copy name", onClick: () => navigator.clipboard.writeText(o.name) },
                      { label: "Copy qualified name", onClick: () => navigator.clipboard.writeText(qualifiedName(c.driver, db, o.schema, o.name)) },
                    ])
                  }
                />
              );
            })}
        </div>
      );
    }), functionsGroup];
  };

  const renderConnection = (c: ConnectionConfig, depth: number, parentHit = false) => {
    if (!parentHit && !connVisible(c)) return null;
    const ckey = `c:${c.id}`;
    const cAll = parentHit || hit(c.name);
    const cOpen = expanded.has(ckey) || (!!f && !cAll && connHasHit(c));
    const dbl = dbs[c.id];
    return (
      <div key={c.id}>
        <Row
          depth={depth}
          icon={cOpen ? "▾" : "▸"}
          driver={c.driver}
          label={c.name}
          hl={f}
          bold
          off={!dbl?.data}
          selected={selected === ckey}
          onClick={() => setSelected(ckey)}
          onDoubleClick={() => openConnection(c)}
          onTwisty={() => openConnection(c)}
          dnd={{
            draggable: true,
            onDragStart: (e) => {
              e.dataTransfer.setData("application/x-everysql-conn", c.id);
              e.dataTransfer.effectAllowed = "move";
            },
            // Dropping onto a connection means "into the same folder as it".
            ...dropOn(c.folder),
          }}
          onContextMenu={(e) =>
            menu.open(e, [
              ...(dbl?.data ? [] : [{ label: "Connect", onClick: () => openConnection(c) }, { separator: true }]),
              { label: "New query", onClick: () => onNewQuery(c) },
              ...(c.driver !== "sqlite"
                ? [{ label: c.driver === "oracle" ? "New schema…" : "New database…", onClick: () => props.onCreateDatabase(c, (name) => afterCreate(c, name)) }]
                : []),
              { label: "Execute SQL file…", onClick: () => props.onExecuteFile(c, undefined, () => refreshConnection(c)) },
              { label: "Refresh", onClick: () => refreshConnection(c) },
              { label: "Disconnect", onClick: () => disconnect(c), disabled: !dbl?.data },
              { separator: true },
              { label: "Edit connection…", onClick: () => onEdit(c) },
              { label: "Move to folder…", onClick: () => moveToFolder(c) },
              { label: "Delete connection", danger: true, onClick: () => onDelete(c) },
            ])
          }
        />
        {cOpen && dbl?.loading && (
          <Row depth={depth + 1} label="Connecting…" muted spinner action={{ label: "Cancel", onClick: () => cancelConnect(c) }} />
        )}
        {cOpen && dbl?.error && <ErrorRow depth={depth + 1} text={dbl.error} onRetry={() => loadDbs(c)} />}
        {cOpen &&
          dbl?.data?.map((db) => {
            if (f && !cAll && !hit(db) && !dbHasHit(c, db)) return null;
            const dkey = `d:${c.id}:${db}`;
            const dAll = cAll || hit(db);
            const dOpen = expanded.has(dkey) || (!!f && !dAll && dbHasHit(c, db));
            const ol = objs[`${c.id}:${db}`];
            const refresh = () => {
              toggle(dkey, true);
              loadObjs(c, db);
            };
            const withObjects = async (fn: (list: DbObject[]) => void) => {
              try {
                fn(ol?.data ?? (await listObjects(c.id, c.driver, db)));
              } catch (e) {
                alert(errorText(e));
              }
            };
            return (
              <div key={dkey}>
                <Row
                  depth={depth + 1}
                  icon={dOpen ? "▾" : "▸"}
                  label={db}
                  hl={f}
                  node={<NodeIcon kind="database" open={!!ol?.data} />}
                  selected={selected === dkey}
                  onClick={() => setSelected(dkey)}
                  onDoubleClick={() => openDatabase(c, db)}
                  onTwisty={() => openDatabase(c, db)}
                  onContextMenu={(e) =>
                    menu.open(e, [
                      ol?.data || ol?.loading
                        ? { label: "Close database", onClick: () => closeDatabase(c, db) }
                        : { label: "Open database", onClick: () => openDatabase(c, db) },
                      { separator: true },
                      { label: "New query", onClick: () => onNewQuery(c, db) },
                      {
                        label: "New table…",
                        onClick: () => props.onDesignTable(c, db, hasSchemas(c.driver) ? (c.driver === "mssql" ? "dbo" : "public") : null, null),
                      },
                      { label: "Execute SQL file…", onClick: () => props.onExecuteFile(c, db, refresh) },
                      { label: "Dump SQL file…", onClick: () => withObjects((list) => props.onDump(c, db, list, list)) },
                      { separator: true },
                      { label: "Refresh", onClick: refresh },
                      ...(c.driver !== "sqlite"
                        ? [
                            { separator: true },
                            {
                              label: c.driver === "oracle" ? "Drop schema…" : "Drop database…",
                              danger: true,
                              onClick: () =>
                                props.onDropDatabase(c, db, () => {
                                  setObjs((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== `${c.id}:${db}`)));
                                  setExpanded((s) => new Set([...s].filter((k) => !k.startsWith(`d:${c.id}:${db}`) && !k.includes(`:${c.id}:${db}:`))));
                                  loadDbs(c);
                                }),
                            },
                          ]
                        : []),
                    ])
                  }
                />
                {dOpen && ol?.loading && (
                  <Row depth={depth + 2} label="Loading…" muted spinner action={{ label: "Cancel", onClick: () => cancelOpenDatabase(c, db) }} />
                )}
                {dOpen && ol?.error && <ErrorRow depth={depth + 2} text={ol.error} onRetry={() => loadObjs(c, db)} />}
                {dOpen &&
                  ol?.data &&
                  (hasSchemas(c.driver)
                    ? schemasOf(ol.data, routines[`${c.id}:${db}`] ?? []).map((schema) => {
                        if (f && !dAll && !hit(schema) && !schemaHasHit(c, db, schema)) return null;
                        const skey = `s:${c.id}:${db}:${schema}`;
                        const sAll = dAll || hit(schema);
                        const sOpen = expanded.has(skey) || (!!f && !sAll && schemaHasHit(c, db, schema));
                        return (
                          <div key={skey}>
                            <Row
                              depth={depth + 2}
                              icon={sOpen ? "▾" : "▸"}
                              node={<NodeIcon kind="schema" open={openedSchemas.has(skey)} />}
                              label={schema}
                              hl={f}
                              selected={selected === skey}
                              onClick={() => setSelected(skey)}
                              onDoubleClick={() => openSchema(skey)}
                              onTwisty={() => openSchema(skey)}
                              onContextMenu={(e) =>
                                menu.open(e, [
                                  { label: "New query", onClick: () => onNewQuery(c, db) },
                                  { label: "New table…", onClick: () => props.onDesignTable(c, db, schema, null) },
                                  {
                                    label: "Dump SQL file…",
                                    onClick: () => props.onDump(c, db, ol.data!.filter((o) => o.schema === schema), ol.data!),
                                  },
                                  { label: "Refresh", onClick: refresh },
                                ])
                              }
                            />
                            {sOpen && renderObjects(c, db, ol.data!, schema, depth + 3, sAll)}
                          </div>
                        );
                      })
                    : renderObjects(c, db, ol.data, null, depth + 2, dAll))}
              </div>
            );
          })}
      </div>
    );
  };

  const byName = (a: ConnectionConfig, b: ConnectionConfig) => a.name.localeCompare(b.name);

  const renderFolder = (path: string, depth: number, parentHit = false): React.ReactNode => {
    if (!parentHit && !folderVisible(path)) return null;
    const fAll = parentHit || hit(baseOf(path));
    const open = !collapsed.has(path) || (!!f && !fAll);
    const subfolders = folders.filter((x) => parentOf(x) === path);
    const conns = connections.filter((c) => c.folder === path).sort(byName);
    const count = connections.filter((c) => c.folder === path || c.folder.startsWith(path + "/")).length;
    return (
      <div key={"f:" + path}>
        <Row
          depth={depth}
          icon={open ? "▾" : "▸"}
          glyph={open ? "📂" : "📁"}
          label={baseOf(path)}
          hl={f}
          count={count}
          dropActive={dropTarget === path}
          onClick={() => toggleFolder(path)}
          dnd={{
            draggable: true,
            onDragStart: (e) => {
              e.dataTransfer.setData("application/x-everysql-folder", path);
              e.dataTransfer.effectAllowed = "move";
            },
            ...dropOn(path),
          }}
          onContextMenu={(e) =>
            menu.open(e, [
              { label: "New connection here…", onClick: () => props.onNewConnection(path) },
              { label: "New sub-folder…", onClick: () => newFolder(path) },
              { separator: true },
              { label: "Rename…", onClick: () => renameFolder(path) },
              { label: "Delete folder (keep connections)", danger: true, onClick: () => run(api.deleteFolder(path)) },
            ])
          }
        />
        {open && (
          <>
            {subfolders.map((s) => renderFolder(s, depth + 1, fAll))}
            {conns.map((c) => renderConnection(c, depth + 1, fAll))}
          </>
        )}
      </div>
    );
  };

  const topFolders = folders.filter((x) => !x.includes("/"));
  const topConns = connections.filter((c) => !c.folder).sort(byName);

  return (
    <div className="sidebar">
      <div className="sidebar-head">
        <div className="sidebar-search">
          <input
            ref={filterRef}
            className="sidebar-filter"
            placeholder="Search…"
            title="Search connections, databases, schemas and tables. Tip: just start typing in the tree."
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFilter("");
                treeRef.current?.focus();
              } else if (e.key === "ArrowDown" || e.key === "Enter") {
                e.preventDefault();
                treeRef.current?.focus();
              }
            }}
            spellCheck={false}
          />
          {filter && (
            <button className="search-clear" title="Clear (Esc)" onClick={() => setFilter("")}>
              ×
            </button>
          )}
        </div>
        <button className="btn icon" title="New folder" onClick={() => newFolder("")}>📁＋</button>
      </div>
      <div
        ref={treeRef}
        tabIndex={0}
        onKeyDown={treeKeyDown}
        className={"tree" + (dropTarget === "" ? " drop-root" : "")}
        {...dropOn("")}
        onContextMenu={(e) =>
          menu.open(e, [
            { label: "New connection…", onClick: () => props.onNewConnection("") },
            { label: "New folder…", onClick: () => newFolder("") },
          ])
        }
      >
        {connections.length === 0 && folders.length === 0 && (
          <div className="tree-empty">
            <p>No connections yet.</p>
            <button className="btn primary" onClick={() => props.onNewConnection("")}>＋ New connection</button>
          </div>
        )}
        {topFolders.map((p) => renderFolder(p, 0))}
        {topConns.map((c) => renderConnection(c, 0))}
        {f && !topFolders.some(folderVisible) && !topConns.some(connVisible) && (
          <div className="tree-empty">No matches in opened connections.</div>
        )}
      </div>
      {menu.element}
      {prompt && (
        <PromptDialog
          title={prompt.title}
          label={prompt.label}
          initial={prompt.initial}
          hint={prompt.hint}
          suggestions={prompt.suggestions}
          onCancel={() => setPrompt(null)}
          onOk={(v) => {
            setPrompt(null);
            prompt.ok(v);
          }}
        />
      )}
    </div>
  );
}

function Row(props: {
  depth: number;
  label: string;
  /** Search text to highlight in the label. */
  hl?: string;
  icon?: string;
  glyph?: string;
  driver?: Driver;
  count?: number;
  bold?: boolean;
  muted?: boolean;
  /** Connection not connected: draw the driver logo gray. */
  off?: boolean;
  /** Icon to show in place of `glyph`. */
  node?: React.ReactNode;
  spinner?: boolean;
  /** A small button at the end of the row, such as Cancel. */
  action?: { label: string; onClick: () => void };
  selected?: boolean;
  dropActive?: boolean;
  dnd?: React.HTMLAttributes<HTMLDivElement> & { draggable?: boolean };
  onClick?: () => void;
  onDoubleClick?: () => void;
  /** Clicking the ▸/▾ arrow (instead of the row's onClick). */
  onTwisty?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <div
      className={
        "tree-row" +
        (props.selected ? " selected" : "") +
        (props.muted ? " muted" : "") +
        (props.bold ? " bold" : "") +
        (props.dropActive ? " drop-target" : "")
      }
      style={{ paddingLeft: 6 + props.depth * 14 }}
      onClick={props.onClick}
      onDoubleClick={props.onDoubleClick}
      onContextMenu={props.onContextMenu}
      title={props.label}
      {...props.dnd}
    >
      <span
        className={"tree-twisty" + (props.onTwisty ? " clickable" : "")}
        onClick={
          props.onTwisty &&
          ((e) => {
            e.stopPropagation();
            props.onTwisty!();
          })
        }
        onDoubleClick={props.onTwisty && ((e) => e.stopPropagation())}
      >
        {props.icon ?? ""}
      </span>
      {props.spinner && <span className="spinner small" />}
      {props.driver && <DriverIcon driver={props.driver} off={props.off} />}
      {props.node}
      {props.glyph && <span className="tree-glyph">{props.glyph}</span>}
      <span className="tree-label">
        <Highlight text={props.label} query={props.hl} />
      </span>
      {props.count !== undefined && <span className="tree-count">{props.count}</span>}
      {props.action && (
        <button
          className="tree-action"
          onClick={(e) => {
            e.stopPropagation();
            props.action!.onClick();
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {props.action.label}
        </button>
      )}
    </div>
  );
}

function ErrorRow({ depth, text, onRetry }: { depth: number; text: string; onRetry: () => void }) {
  return (
    <div className="tree-error" style={{ paddingLeft: 20 + depth * 14 }}>
      <div>{text}</div>
      <button className="btn small" onClick={onRetry}>Retry</button>
    </div>
  );
}

function Highlight({ text, query }: { text: string; query?: string }) {
  const q = query?.trim().toLowerCase();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, at)) {
    if (i > at) parts.push(text.slice(at, i));
    parts.push(<mark key={i}>{text.slice(i, i + q.length)}</mark>);
    at = i + q.length;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}
