// SQL dumps and table copies. Everything goes through the generic `execute`
// command, so it works the same for every database.
import type { ConnectionConfig, DbObject, Driver } from "./types";
import { api, queryOne } from "./api";
import * as D from "./dialect";

export interface Col {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  pk: boolean;
  /** Auto-increment / identity / serial column. */
  auto: boolean;
}

export interface Task {
  log: (msg: string) => void;
  progress: (done: number, total: number) => void;
  cancelled: () => boolean;
}

export class Cancelled extends Error {
  constructor() {
    super("Cancelled");
  }
}

const isMy = (d: Driver) => d === "mysql" || d === "mariadb";
const family = (d: Driver) => (isMy(d) ? "mysql" : d);
const PAGE = 1000;

// ---------------------------------------------------------------- metadata

export async function getColumns(c: ConnectionConfig, db: string, schema: string | null, table: string): Promise<Col[]> {
  const r = await queryOne(c.id, D.sessionDb(c.driver, db), D.columnsSql(c.driver, db, schema, table));
  const i = (n: string) => r.columns.indexOf(n);
  const [iN, iT, iNu, iD, iK, iE] = ["Name", "Type", "Nullable", "Default", "Key", "Extra"].map(i);
  const cols = r.rows.map((row) => {
    const extra = (iE >= 0 ? row[iE] : "") ?? "";
    const def = iD >= 0 ? row[iD] : null;
    return {
      name: row[iN] ?? "",
      type: row[iT] ?? "",
      nullable: row[iNu] !== "NO",
      default: def,
      pk: row[iK] === "PRI",
      auto: /auto_increment|identity|serial/i.test(extra) || /^nextval\(/i.test(def ?? ""),
    };
  });
  // SQLite: a lone INTEGER PRIMARY KEY is the auto-incrementing rowid.
  if (c.driver === "sqlite") {
    const pks = cols.filter((x) => x.pk);
    if (pks.length === 1 && /^integer$/i.test(pks[0].type)) pks[0].auto = true;
  }
  return cols;
}

// ---------------------------------------------------------------- types

const TYPES: Record<string, Record<string, string>> = {
  bool: { mysql: "TINYINT(1)", postgres: "boolean", mssql: "BIT", oracle: "NUMBER(1)", sqlite: "INTEGER" },
  smallint: { mysql: "SMALLINT", postgres: "smallint", mssql: "SMALLINT", oracle: "NUMBER(5)", sqlite: "INTEGER" },
  int: { mysql: "INT", postgres: "integer", mssql: "INT", oracle: "NUMBER(10)", sqlite: "INTEGER" },
  bigint: { mysql: "BIGINT", postgres: "bigint", mssql: "BIGINT", oracle: "NUMBER(19)", sqlite: "INTEGER" },
  float: { mysql: "DOUBLE", postgres: "double precision", mssql: "FLOAT", oracle: "BINARY_DOUBLE", sqlite: "REAL" },
  text: { mysql: "LONGTEXT", postgres: "text", mssql: "NVARCHAR(MAX)", oracle: "CLOB", sqlite: "TEXT" },
  json: { mysql: "JSON", postgres: "jsonb", mssql: "NVARCHAR(MAX)", oracle: "CLOB", sqlite: "TEXT" },
  uuid: { mysql: "CHAR(36)", postgres: "uuid", mssql: "UNIQUEIDENTIFIER", oracle: "CHAR(36)", sqlite: "TEXT" },
  date: { mysql: "DATE", postgres: "date", mssql: "DATE", oracle: "DATE", sqlite: "TEXT" },
  time: { mysql: "TIME", postgres: "time", mssql: "TIME", oracle: "VARCHAR2(20)", sqlite: "TEXT" },
  datetime: { mysql: "DATETIME(6)", postgres: "timestamp", mssql: "DATETIME2", oracle: "TIMESTAMP", sqlite: "TEXT" },
  binary: { mysql: "LONGBLOB", postgres: "bytea", mssql: "VARBINARY(MAX)", oracle: "BLOB", sqlite: "BLOB" },
};

function typeClass(type: string): { cls: string; args: number[] } {
  const t = type.toLowerCase().trim();
  const args = (t.match(/\(([^)]*)\)/)?.[1] ?? "")
    .split(",")
    .map((x) => parseInt(x, 10))
    .filter((x) => !isNaN(x));
  const base = t.replace(/\(.*?\)/g, "").replace(/\s+unsigned|\s+zerofill/g, "").trim();
  if (/^(bool|boolean)$/.test(base) || (base === "bit" && (args[0] ?? 1) === 1) || (base === "tinyint" && args[0] === 1)) return { cls: "bool", args };
  if (/^(tinyint|smallint|int2)$/.test(base)) return { cls: "smallint", args };
  if (/^(int|integer|int4|mediumint|serial)$/.test(base)) return { cls: "int", args };
  if (/^(bigint|int8|bigserial)$/.test(base)) return { cls: "bigint", args };
  if (/^(decimal|numeric|number|money|smallmoney|dec)$/.test(base)) return { cls: "decimal", args };
  if (/^(float|real|double|double precision|float4|float8|binary_double|binary_float)$/.test(base)) return { cls: "float", args };
  if (/^(char|nchar|character|bpchar)$/.test(base)) return { cls: "char", args };
  if (/^(varchar|nvarchar|varchar2|nvarchar2|character varying|varying)$/.test(base)) return { cls: "varchar", args };
  if (/^(json|jsonb)$/.test(base)) return { cls: "json", args };
  if (/^(uuid|uniqueidentifier)$/.test(base)) return { cls: "uuid", args };
  if (/^date$/.test(base)) return { cls: "date", args };
  if (/^time( without time zone| with time zone)?$/.test(base)) return { cls: "time", args };
  if (/datetime|timestamp|smalldatetime|datetimeoffset/.test(base)) return { cls: "datetime", args };
  if (/blob|bytea|binary|varbinary|image|raw/.test(base)) return { cls: "binary", args };
  if (/^(enum|set)$/.test(base)) return { cls: "varchar", args: [255] };
  return { cls: "text", args };
}

export function mapType(type: string, from: Driver, to: Driver): string {
  if (family(from) === family(to)) return type;
  const { cls, args } = typeClass(type);
  const t = family(to);
  if (cls === "decimal") {
    const [p, s] = args;
    if (t === "sqlite") return "NUMERIC";
    if (p === undefined) return t === "postgres" ? "numeric" : t === "oracle" ? "NUMBER" : "DECIMAL(38,10)";
    const ps = `(${Math.min(p, t === "mysql" ? 65 : 38)},${s ?? 0})`;
    return t === "oracle" ? `NUMBER${ps}` : t === "postgres" ? `numeric${ps}` : `DECIMAL${ps}`;
  }
  if (cls === "char" || cls === "varchar") {
    const n = args[0];
    if (t === "sqlite") return "TEXT";
    if (!n || n < 0 || n > 4000) return TYPES.text[t];
    if (cls === "char") return t === "postgres" ? `char(${n})` : t === "mssql" || t === "oracle" ? `NCHAR(${n})` : `CHAR(${n})`;
    return t === "postgres" ? `varchar(${n})` : t === "mssql" ? `NVARCHAR(${n})` : t === "oracle" ? `VARCHAR2(${n} CHAR)` : `VARCHAR(${n})`;
  }
  return TYPES[cls]?.[t] ?? TYPES.text[t];
}

function mapDefault(def: string | null, from: Driver, to: Driver): string | null {
  if (def === null || def === "") return null;
  if (/^nextval\(/i.test(def)) return null;
  if (family(from) === family(to)) return def;
  let v = def.trim();
  while (/^\(.*\)$/.test(v)) v = v.slice(1, -1).trim(); // SQL Server: ((0)), ('x')
  v = v.replace(/::[a-z ]+(\[\])?$/i, ""); // PostgreSQL casts
  if (/^N?'(.*)'$/s.test(v)) return v.replace(/^N/, "");
  if (/^-?\d+(\.\d+)?$/.test(v)) return v;
  if (/^(current_timestamp(\(\d*\))?|now\(\)|getdate\(\)|sysdate|systimestamp|localtimestamp)$/i.test(v)) return "CURRENT_TIMESTAMP";
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === "true" ? "1" : "0";
  return null; // functions that don't translate
}

/** CREATE TABLE built from column metadata, for any target database. */
export function createTableSql(to: Driver, qualified: string, cols: Col[], from: Driver): string {
  const pks = cols.filter((c) => c.pk);
  const lines = cols.map((c) => {
    let type = mapType(c.type, from, to);
    const t = family(to);
    // Unbounded text can't be a key in MySQL, SQL Server or Oracle.
    if (c.pk && type === TYPES.text[t] && t !== "postgres" && t !== "sqlite") {
      type = t === "mssql" ? "NVARCHAR(450)" : t === "oracle" ? "VARCHAR2(255 CHAR)" : "VARCHAR(255)";
    }
    let s = `  ${D.quoteIdent(to, c.name)} `;
    if (c.auto) {
      if (to === "sqlite" && pks.length === 1 && c.pk) return `${s}INTEGER PRIMARY KEY AUTOINCREMENT`;
      if (from === "postgres" && to === "postgres") type = type.replace(/^serial$/i, "integer").replace(/^bigserial$/i, "bigint");
      if (isMy(to)) s += `${type} NOT NULL AUTO_INCREMENT`;
      else if (to === "postgres" || to === "oracle") s += `${type} GENERATED BY DEFAULT AS IDENTITY`;
      else if (to === "mssql") s += `${type} IDENTITY(1,1) NOT NULL`;
      else s += type;
      return s;
    }
    s += type;
    let def = mapDefault(c.default, from, to);
    if (def !== null && family(from) !== family(to)) {
      // MySQL won't take a plain default on TEXT/BLOB/JSON columns.
      if (isMy(to) && /^(LONGTEXT|LONGBLOB|JSON)$/.test(type)) def = null;
      else if (to === "postgres" && type === "boolean") def = def === "0" ? "false" : def === "1" ? "true" : def;
    }
    if (def !== null) s += ` DEFAULT ${def}`;
    if (!c.nullable) s += " NOT NULL";
    return s;
  });
  const sqliteInlinePk = to === "sqlite" && pks.length === 1 && pks[0].auto;
  if (pks.length && !sqliteInlinePk) lines.push(`  PRIMARY KEY (${pks.map((c) => D.quoteIdent(to, c.name)).join(", ")})`);
  return `CREATE TABLE ${qualified} (\n${lines.join(",\n")}\n)`;
}

// ---------------------------------------------------------------- values

const NUMERIC = new Set(["bool", "smallint", "int", "bigint", "decimal", "float"]);

export function valueLiteral(to: Driver, col: Col, v: string | null, from: Driver): string {
  if (v === null) return "NULL";
  const { cls } = typeClass(col.type);
  if (cls === "bool" && from === "postgres" && to !== "postgres") {
    if (v === "t" || v === "true") return "1";
    if (v === "f" || v === "false") return "0";
  }
  if (cls === "binary") {
    let hex: string | null = null;
    if (/^0x[0-9a-f]*$/i.test(v)) hex = v.slice(2);
    else if (/^\\x[0-9a-f]*$/i.test(v)) hex = v.slice(2);
    if (hex !== null) {
      switch (to) {
        case "postgres":
          return `'\\x${hex}'`;
        case "mssql":
          return `0x${hex}`;
        case "oracle":
          return hex.length ? `HEXTORAW('${hex}')` : "EMPTY_BLOB()";
        default:
          return `X'${hex}'`;
      }
    }
  }
  // PostgreSQL booleans take '1'/'0'/'t'/'f' as text but not the number 1.
  if (cls === "bool" && to === "postgres") return D.quoteLiteral(to, v);
  if (NUMERIC.has(cls) && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v)) return v;
  if (to === "mssql" && cls === "datetime" && /^(datetime|smalldatetime)$/i.test(col.type.trim())) {
    // DATETIME only takes 3 fractional digits.
    v = v.replace(/(\.\d{3})\d+/, "$1");
  }
  return D.quoteLiteral(to, v);
}

/** INSERT statements, batched into multi-row VALUES where the database allows it. */
export function insertStatements(to: Driver, qualified: string, cols: Col[], rows: (string | null)[][], from: Driver, batch = 100): string[] {
  const colList = cols.map((c) => D.quoteIdent(to, c.name)).join(", ");
  const tuples = rows.map((r) => `(${r.map((v, i) => valueLiteral(to, cols[i], v, from)).join(", ")})`);
  const size = to === "oracle" ? 1 : batch;
  const out: string[] = [];
  for (let i = 0; i < tuples.length; i += size) {
    out.push(`INSERT INTO ${qualified} (${colList}) VALUES\n${tuples.slice(i, i + size).join(",\n")}`);
  }
  return out;
}

/** Reads a table page by page (ordered by primary key when there is one). */
async function* readRows(c: ConnectionConfig, db: string, o: DbObject, cols: Col[], task: Task) {
  const d = c.driver;
  const table = D.qualifiedName(d, db, o.schema, o.name);
  const select = cols.map((x) => D.quoteIdent(d, x.name)).join(", ");
  const order = cols.filter((x) => x.pk).map((x) => D.quoteIdent(d, x.name)).join(", ") || D.quoteIdent(d, cols[0].name);
  for (let offset = 0; ; offset += PAGE) {
    if (task.cancelled()) throw new Cancelled();
    const sql = D.selectPageSql(d, table, { limit: PAGE, offset, orderBy: order }).replace(/^SELECT \*/, `SELECT ${select}`);
    const r = await queryOne(c.id, D.sessionDb(d, db), sql, PAGE);
    if (r.rows.length) yield r.rows;
    if (r.rows.length < PAGE) return;
  }
}

async function countRows(c: ConnectionConfig, db: string, o: DbObject): Promise<number> {
  try {
    const r = await queryOne(c.id, D.sessionDb(c.driver, db), D.countSql(D.qualifiedName(c.driver, db, o.schema, o.name)));
    return Number(r.rows[0]?.[0] ?? 0);
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- DDL helpers

const term = (d: Driver) => (d === "mssql" ? ";\nGO\n" : ";\n");

function dropTableSql(d: Driver, qualified: string, view = false): string {
  const kind = view ? "VIEW" : "TABLE";
  switch (d) {
    case "mssql":
      return `IF OBJECT_ID(N'${qualified.replace(/'/g, "''")}', N'${view ? "V" : "U"}') IS NOT NULL DROP ${kind} ${qualified}${term(d)}`;
    case "oracle":
      return `BEGIN\n  EXECUTE IMMEDIATE 'DROP ${kind} ${qualified.replace(/'/g, "''")}${view ? "" : " CASCADE CONSTRAINTS"}';\nEXCEPTION WHEN OTHERS THEN IF SQLCODE != -942 THEN RAISE; END IF;\nEND;\n/\n`;
    default:
      return `DROP ${kind} IF EXISTS ${qualified}${term(d)}`;
  }
}

/** The database's own DDL where it has one (keeps indexes etc.), else generated. */
async function nativeTableDdl(c: ConnectionConfig, db: string, o: DbObject, cols: Col[]): Promise<string> {
  const d = c.driver;
  const qualified = D.qualifiedName(d, db, o.schema, o.name);
  const sql = D.ddlSql(d, db, o.schema, o.name, "table");
  if (sql && d !== "oracle") {
    try {
      const r = await queryOne(c.id, D.sessionDb(d, db), sql);
      const row = r.rows[r.rows.length - 1] ?? [];
      const ddl = (isMy(d) ? row[1] : row[0]) ?? "";
      if (ddl) return ddl.trim().replace(/;\s*$/, "");
    } catch {
      /* fall back to generated DDL */
    }
  }
  return createTableSql(d, d === "sqlite" ? D.quoteIdent(d, o.name) : qualified, cols, d);
}

async function viewDdl(c: ConnectionConfig, db: string, o: DbObject): Promise<string | null> {
  const d = c.driver;
  const sql = D.ddlSql(d, db, o.schema, o.name, "view");
  if (!sql) return null;
  const r = await queryOne(c.id, D.sessionDb(d, db), sql);
  const row = r.rows[r.rows.length - 1] ?? [];
  let ddl = ((isMy(d) ? row[1] : row[0]) ?? "").trim().replace(/;\s*$/, "");
  if (isMy(d)) ddl = ddl.replace(/ DEFINER=`[^`]*`@`[^`]*`/, "");
  if (d === "oracle") ddl = ddl.replace(new RegExp(`"${db.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\.`, "g"), "");
  return ddl || null;
}

/** PostgreSQL: secondary indexes, and constraints to add after the data. */
async function pgExtras(c: ConnectionConfig, db: string, o: DbObject) {
  const reg = `(quote_ident('${(o.schema ?? "public").replace(/'/g, "''")}') || '.' || quote_ident('${o.name.replace(/'/g, "''")}'))::regclass`;
  const qualified = D.qualifiedName("postgres", db, o.schema, o.name);
  const idx = await queryOne(
    c.id,
    db,
    `SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i WHERE i.indrelid = ${reg}
     AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid)`,
  );
  const cons = await queryOne(
    c.id,
    db,
    `SELECT contype, 'ALTER TABLE ${qualified.replace(/'/g, "''")} ADD CONSTRAINT ' || quote_ident(conname) || ' ' || pg_get_constraintdef(oid)
     FROM pg_constraint WHERE conrelid = ${reg} AND contype IN ('u', 'c', 'f', 'x') ORDER BY contype DESC`,
  );
  return {
    indexes: idx.rows.map((r) => r[0] ?? "").filter(Boolean),
    constraints: cons.rows.filter((r) => r[0] !== "f").map((r) => r[1] ?? ""),
    foreignKeys: cons.rows.filter((r) => r[0] === "f").map((r) => r[1] ?? ""),
  };
}

function pgResetSequences(qualified: string, cols: Col[]): string[] {
  return cols
    .filter((c) => c.auto)
    .map((c) => {
      const col = D.quoteIdent("postgres", c.name);
      return `SELECT setval(pg_get_serial_sequence('${qualified.replace(/'/g, "''")}', '${c.name.replace(/'/g, "''")}'), COALESCE((SELECT MAX(${col}) FROM ${qualified}), 0) + 1, false)`;
    });
}

// ---------------------------------------------------------------- dump

export interface DumpOptions {
  structure: boolean;
  data: boolean;
  drop: boolean;
}

export async function dumpToFile(
  c: ConnectionConfig,
  db: string,
  objects: DbObject[],
  path: string,
  opts: DumpOptions,
  task: Task,
): Promise<void> {
  const d = c.driver;
  const t = term(d);
  let buf = "";
  let first = true;
  const flush = async (force = false) => {
    if (!force && buf.length < 1 << 20) return;
    if (first) await api.writeTextFile(path, buf);
    else await api.appendTextFile(path, buf);
    first = false;
    buf = "";
  };
  const emit = async (s: string) => {
    buf += s;
    await flush();
  };

  const tables = objects.filter((o) => o.type === "table");
  const views = objects.filter((o) => o.type === "view");
  await emit(
    `-- EverySQL dump\n-- Source: ${D.driverInfo(d).label}, ${D.databaseLabel(d).toLowerCase()} ${db}\n-- Date: ${new Date().toISOString()}\n-- Contents: ${[opts.structure && "structure", opts.data && "data"].filter(Boolean).join(" + ")}\n\n`,
  );
  if (isMy(d)) await emit(`SET NAMES utf8mb4${t}SET FOREIGN_KEY_CHECKS = 0${t}\n`);
  if (d === "sqlite") await emit(`PRAGMA foreign_keys = OFF${t}BEGIN TRANSACTION${t}\n`);
  if (d === "postgres") await emit(`SET client_encoding = 'UTF8'${t}\n`);
  if (d === "oracle") await emit(`ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'${t}ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'${t}\n`);

  // Names in the dump are left unqualified (except where the schema is the
  // point, e.g. PostgreSQL/SQL Server schemas) so it can be loaded elsewhere.
  const name = (o: DbObject) => (D.hasSchemas(d) ? D.qualifiedName(d, db, o.schema, o.name) : D.quoteIdent(d, o.name));
  const total = tables.length + (opts.structure ? views.length : 0);
  let done = 0;
  const deferred: string[] = [];

  if (opts.structure && opts.drop) {
    for (const o of [...views].reverse()) await emit(dropTableSql(d, name(o), true));
    for (const o of [...tables].reverse()) await emit(dropTableSql(d, name(o)));
    await emit("\n");
  }

  for (const o of tables) {
    if (task.cancelled()) throw new Cancelled();
    task.log(`Table ${o.schema ? o.schema + "." : ""}${o.name}`);
    const cols = await getColumns(c, db, o.schema, o.name);
    if (!cols.length) continue;
    const q = name(o);
    if (opts.structure) {
      let ddl = await nativeTableDdl(c, db, o, cols);
      if (d === "sqlite" || isMy(d)) ddl = ddl.replace(/^(CREATE\s+TABLE\s+)("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[^\s(]+)/i, `$1${q}`);
      await emit(`-- Table ${o.name}\n${ddl}${t}`);
      if (d === "postgres") {
        const extra = await pgExtras(c, db, o);
        for (const s of [...extra.constraints, ...extra.indexes]) await emit(`${s}${t}`);
        deferred.push(...extra.foreignKeys);
      }
      await emit("\n");
    }
    if (opts.data) {
      const n = await countRows(c, db, o);
      let read = 0;
      const identity = d === "mssql" && cols.some((x) => x.auto);
      if (identity) await emit(`SET IDENTITY_INSERT ${q} ON${t}`);
      for await (const rows of readRows(c, db, o, cols, task)) {
        for (const s of insertStatements(d, q, cols, rows, d)) await emit(`${s}${t}`);
        read += rows.length;
        task.log(`Table ${o.name}: ${read.toLocaleString()} / ${n.toLocaleString()} rows`);
      }
      if (identity) await emit(`SET IDENTITY_INSERT ${q} OFF${t}`);
      if (d === "postgres") for (const s of pgResetSequences(q, cols)) await emit(`${s}${t}`);
      await emit("\n");
    }
    task.progress(++done, total);
  }

  if (opts.structure) {
    for (const o of views) {
      if (task.cancelled()) throw new Cancelled();
      task.log(`View ${o.name}`);
      try {
        const ddl = await viewDdl(c, db, o);
        if (ddl) await emit(`-- View ${o.name}\n${ddl}${t}\n`);
      } catch (e) {
        await emit(`-- View ${o.name}: could not read definition: ${String(e).replace(/\n/g, " ")}\n\n`);
      }
      task.progress(++done, total);
    }
    if (deferred.length) {
      await emit("-- Foreign keys\n");
      for (const s of deferred) await emit(`${s}${t}`);
    }
  }

  if (isMy(d)) await emit(`\nSET FOREIGN_KEY_CHECKS = 1${t}`);
  if (d === "sqlite") await emit(`\nCOMMIT${t}PRAGMA foreign_keys = ON${t}`);
  await flush(true);
}

// ---------------------------------------------------------------- copy

export interface CopyOptions {
  target: ConnectionConfig;
  targetDb: string;
  targetSchema: string | null;
  targetName: string;
  data: boolean;
  drop: boolean;
}

async function runOn(c: ConnectionConfig, db: string, sql: string, split = false) {
  const results = await api.execute(c.id, D.sessionDb(c.driver, db), sql, { split, maxRows: 1 });
  const failed = results.find((r) => r.error);
  if (failed) throw new Error(`${failed.error}\n\n${failed.sql.slice(0, 500)}`);
}

export async function copyTable(src: ConnectionConfig, srcDb: string, o: DbObject, opts: CopyOptions, task: Task): Promise<void> {
  const from = src.driver;
  const to = opts.target.driver;
  const tgtDb = opts.targetDb;
  const tq = D.qualifiedName(to, tgtDb, opts.targetSchema, opts.targetName);
  const sq = D.qualifiedName(from, srcDb, o.schema, o.name);
  const sameConn = src.id === opts.target.id;
  const cols = await getColumns(src, srcDb, o.schema, o.name);
  if (!cols.length) throw new Error("The table has no columns (or they could not be read).");

  if (opts.drop) {
    task.log(`Dropping ${tq} if it exists`);
    const drop = dropTableSql(to, tq).replace(/;\nGO\n$|;\n$/, "").replace(/\n\/\n$/, "");
    await runOn(opts.target, tgtDb, drop);
  }

  // Same server, where one statement can read the source and write the target.
  const serverSide =
    sameConn && (isMy(from) || from === "sqlite" || (from === "postgres" && srcDb === tgtDb) || from === "mssql");

  task.log(`Creating ${tq}`);
  if (sameConn && isMy(from)) {
    await runOn(opts.target, tgtDb, `CREATE TABLE ${tq} LIKE ${sq}`);
  } else if (sameConn && from === "postgres" && srcDb === tgtDb) {
    await runOn(opts.target, tgtDb, `CREATE TABLE ${tq} (LIKE ${sq} INCLUDING ALL)`);
  } else {
    await runOn(opts.target, tgtDb, createTableSql(to, tq, cols, from));
  }

  if (!opts.data) return;

  const colList = (d: Driver) => cols.map((x) => D.quoteIdent(d, x.name)).join(", ");
  if (serverSide) {
    task.log("Copying rows on the server…");
    // SQL Server can read another database on the same server with 3-part names.
    const source = from === "mssql" ? `${D.quoteIdent(from, srcDb)}.${sq}` : sq;
    let sql = `INSERT INTO ${tq} (${colList(to)}) SELECT ${colList(from)} FROM ${source}`;
    if (from === "mssql" && cols.some((x) => x.auto)) sql = `SET IDENTITY_INSERT ${tq} ON;\n${sql};\nSET IDENTITY_INSERT ${tq} OFF;`;
    await runOn(opts.target, tgtDb, sql);
    if (to === "postgres") for (const s of pgResetSequences(tq, cols)) await runOn(opts.target, tgtDb, s);
    task.progress(1, 1);
    return;
  }

  const total = await countRows(src, srcDb, o);
  let copied = 0;
  if (to === "oracle") {
    await runOn(opts.target, tgtDb, "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'");
    await runOn(opts.target, tgtDb, "ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'");
  }
  const identity = to === "mssql" && cols.some((x) => x.auto);
  if (identity) await runOn(opts.target, tgtDb, `SET IDENTITY_INSERT ${tq} ON`);
  try {
    for await (const rows of readRows(src, srcDb, o, cols, task)) {
      const stmts = insertStatements(to, tq, cols, rows, from);
      // Several INSERTs per round trip; the backend splits them again.
      const sep = to === "mssql" ? ";\nGO\n" : ";\n";
      for (let i = 0; i < stmts.length; i += 10) await runOn(opts.target, tgtDb, stmts.slice(i, i + 10).join(sep), true);
      copied += rows.length;
      task.log(`Copied ${copied.toLocaleString()} / ${total.toLocaleString()} rows`);
      task.progress(copied, Math.max(total, copied));
    }
  } finally {
    if (identity) await runOn(opts.target, tgtDb, `SET IDENTITY_INSERT ${tq} OFF`).catch(() => {});
  }
  if (to === "postgres") for (const s of pgResetSequences(tq, cols)) await runOn(opts.target, tgtDb, s);
}
