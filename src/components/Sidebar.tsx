import { useState } from "react";
import type { ConnectionConfig, DbObject } from "../types";
import { api, errorText, listDatabases, listObjects } from "../api";
import { driverInfo, hasSchemas, qualifiedName, selectPageSql } from "../dialect";
import { useContextMenu } from "./ContextMenu";

interface Load<T> {
  loading?: boolean;
  data?: T;
  error?: string;
}

interface Props {
  connections: ConnectionConfig[];
  onNewConnection: () => void;
  onEdit: (c: ConnectionConfig) => void;
  onDelete: (c: ConnectionConfig) => void;
  onOpenTable: (c: ConnectionConfig, db: string, obj: DbObject) => void;
  onNewQuery: (c: ConnectionConfig, db?: string, sql?: string) => void;
}

export function Sidebar({ connections, onNewConnection, onEdit, onDelete, onOpenTable, onNewQuery }: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [dbs, setDbs] = useState<Record<string, Load<string[]>>>({});
  const [objs, setObjs] = useState<Record<string, Load<DbObject[]>>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const menu = useContextMenu();

  const toggle = (key: string, open?: boolean) =>
    setExpanded((s) => {
      const n = new Set(s);
      const want = open ?? !n.has(key);
      if (want) n.add(key);
      else n.delete(key);
      return n;
    });

  const loadDbs = async (c: ConnectionConfig) => {
    setDbs((m) => ({ ...m, [c.id]: { loading: true } }));
    try {
      const list = await listDatabases(c.id, c.driver);
      setDbs((m) => ({ ...m, [c.id]: { data: list } }));
      // Open the obvious database right away.
      const auto = c.driver === "sqlite" && list.length === 1 ? list[0] : list.length === 1 ? list[0] : null;
      if (auto) {
        toggle(`d:${c.id}:${auto}`, true);
        loadObjs(c, auto);
      }
    } catch (e) {
      setDbs((m) => ({ ...m, [c.id]: { error: errorText(e) } }));
    }
  };

  const loadObjs = async (c: ConnectionConfig, db: string) => {
    const key = `${c.id}:${db}`;
    setObjs((m) => ({ ...m, [key]: { loading: true } }));
    try {
      const list = await listObjects(c.id, c.driver, db);
      setObjs((m) => ({ ...m, [key]: { data: list } }));
      if (hasSchemas(c.driver)) {
        const schemas = [...new Set(list.map((o) => o.schema ?? ""))];
        const def = c.driver === "postgres" ? "public" : "dbo";
        const open = schemas.includes(def) ? def : schemas.length === 1 ? schemas[0] : null;
        if (open !== null) toggle(`s:${c.id}:${db}:${open}`, true);
      }
    } catch (e) {
      setObjs((m) => ({ ...m, [key]: { error: errorText(e) } }));
    }
  };

  const clickConnection = (c: ConnectionConfig) => {
    const key = `c:${c.id}`;
    setSelected(key);
    const opening = !expanded.has(key);
    toggle(key);
    if (opening && !dbs[c.id]?.data) loadDbs(c);
  };

  const clickDatabase = (c: ConnectionConfig, db: string) => {
    const key = `d:${c.id}:${db}`;
    setSelected(key);
    const opening = !expanded.has(key);
    toggle(key);
    if (opening && !objs[`${c.id}:${db}`]?.data) loadObjs(c, db);
  };

  const disconnect = async (c: ConnectionConfig) => {
    await api.disconnect(c.id).catch(() => {});
    setExpanded((s) => new Set([...s].filter((k) => !k.includes(`:${c.id}`))));
    setDbs((m) => ({ ...m, [c.id]: {} }));
    setObjs((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(c.id + ":"))));
  };

  const refreshConnection = (c: ConnectionConfig) => {
    setObjs((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(c.id + ":"))));
    toggle(`c:${c.id}`, true);
    loadDbs(c);
  };

  const f = filter.trim().toLowerCase();

  const renderObjects = (c: ConnectionConfig, db: string, list: DbObject[], schema: string | null, depth: number) => {
    const inScope = list.filter((o) => (schema === null || o.schema === schema) && (!f || o.name.toLowerCase().includes(f)));
    const groups: [string, DbObject[]][] = [
      ["Tables", inScope.filter((o) => o.type === "table")],
      ["Views", inScope.filter((o) => o.type === "view")],
    ];
    return groups.map(([label, items]) => {
      if (!items.length && label === "Views") return null;
      const gkey = `g:${c.id}:${db}:${schema ?? ""}:${label}`;
      const open = !expanded.has(gkey + ":closed");
      return (
        <div key={gkey}>
          <Row depth={depth} icon={open ? "▾" : "▸"} label={`${label}`} count={items.length} muted onClick={() => toggle(gkey + ":closed")} />
          {open &&
            items.map((o) => {
              const key = `t:${c.id}:${db}:${o.schema ?? ""}:${o.name}`;
              const sql = selectPageSql(c.driver, qualifiedName(c.driver, db, o.schema, o.name), { limit: 100, offset: 0 });
              return (
                <Row
                  key={key}
                  depth={depth + 1}
                  icon={o.type === "view" ? "◫" : "▦"}
                  label={o.name}
                  selected={selected === key}
                  onClick={() => setSelected(key)}
                  onDoubleClick={() => onOpenTable(c, db, o)}
                  onContextMenu={(e) =>
                    menu.open(e, [
                      { label: "Open", onClick: () => onOpenTable(c, db, o) },
                      { label: "Query this " + o.type, onClick: () => onNewQuery(c, db, sql) },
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
    });
  };

  return (
    <div className="sidebar">
      <div className="sidebar-head">
        <input className="sidebar-filter" placeholder="Filter tables…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="tree">
        {connections.length === 0 && (
          <div className="tree-empty">
            <p>No connections yet.</p>
            <button className="btn primary" onClick={onNewConnection}>＋ New connection</button>
          </div>
        )}
        {connections.map((c) => {
          const ckey = `c:${c.id}`;
          const cOpen = expanded.has(ckey);
          const info = driverInfo(c.driver);
          const dbl = dbs[c.id];
          return (
            <div key={c.id}>
              <Row
                depth={0}
                icon={cOpen ? "▾" : "▸"}
                badge={{ text: info.short, color: info.color }}
                label={c.name}
                bold
                live={!!dbl?.data}
                selected={selected === ckey}
                onClick={() => clickConnection(c)}
                onContextMenu={(e) =>
                  menu.open(e, [
                    { label: "New query", onClick: () => onNewQuery(c) },
                    { label: "Refresh", onClick: () => refreshConnection(c) },
                    { label: "Disconnect", onClick: () => disconnect(c), disabled: !dbl?.data },
                    { separator: true },
                    { label: "Edit connection…", onClick: () => onEdit(c) },
                    { label: "Delete connection", danger: true, onClick: () => onDelete(c) },
                  ])
                }
              />
              {cOpen && dbl?.loading && <Row depth={1} label="Connecting…" muted spinner />}
              {cOpen && dbl?.error && <ErrorRow depth={1} text={dbl.error} onRetry={() => loadDbs(c)} />}
              {cOpen &&
                dbl?.data?.map((db) => {
                  const dkey = `d:${c.id}:${db}`;
                  const dOpen = expanded.has(dkey);
                  const ol = objs[`${c.id}:${db}`];
                  return (
                    <div key={dkey}>
                      <Row
                        depth={1}
                        icon={dOpen ? "▾" : "▸"}
                        label={db}
                        glyph="⛁"
                        selected={selected === dkey}
                        onClick={() => clickDatabase(c, db)}
                        onContextMenu={(e) =>
                          menu.open(e, [
                            { label: "New query", onClick: () => onNewQuery(c, db) },
                            { label: "Refresh", onClick: () => { toggle(dkey, true); loadObjs(c, db); } },
                          ])
                        }
                      />
                      {dOpen && ol?.loading && <Row depth={2} label="Loading…" muted spinner />}
                      {dOpen && ol?.error && <ErrorRow depth={2} text={ol.error} onRetry={() => loadObjs(c, db)} />}
                      {dOpen && ol?.data &&
                        (hasSchemas(c.driver)
                          ? [...new Set(ol.data.map((o) => o.schema ?? ""))].map((schema) => {
                              const skey = `s:${c.id}:${db}:${schema}`;
                              const sOpen = expanded.has(skey);
                              return (
                                <div key={skey}>
                                  <Row depth={2} icon={sOpen ? "▾" : "▸"} glyph="◇" label={schema} selected={selected === skey} onClick={() => { setSelected(skey); toggle(skey); }} />
                                  {sOpen && renderObjects(c, db, ol.data!, schema, 3)}
                                </div>
                              );
                            })
                          : renderObjects(c, db, ol.data, null, 2))}
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
      {menu.element}
    </div>
  );
}

function Row(props: {
  depth: number;
  label: string;
  icon?: string;
  glyph?: string;
  badge?: { text: string; color: string };
  count?: number;
  bold?: boolean;
  muted?: boolean;
  live?: boolean;
  spinner?: boolean;
  selected?: boolean;
  onClick?: () => void;
  onDoubleClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <div
      className={"tree-row" + (props.selected ? " selected" : "") + (props.muted ? " muted" : "") + (props.bold ? " bold" : "")}
      style={{ paddingLeft: 6 + props.depth * 14 }}
      onClick={props.onClick}
      onDoubleClick={props.onDoubleClick}
      onContextMenu={props.onContextMenu}
      title={props.label}
    >
      <span className="tree-twisty">{props.icon ?? ""}</span>
      {props.spinner && <span className="spinner small" />}
      {props.badge && (
        <span className="driver-badge" style={{ background: props.badge.color }}>
          {props.badge.text}
        </span>
      )}
      {props.glyph && <span className="tree-glyph">{props.glyph}</span>}
      <span className="tree-label">{props.label}</span>
      {props.count !== undefined && <span className="tree-count">{props.count}</span>}
      {props.live && <span className="live-dot" title="Connected" />}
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
