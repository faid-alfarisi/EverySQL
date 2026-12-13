// Table designer: reads a table's fields and indexes, and turns edits into
// CREATE TABLE / ALTER TABLE statements for each database type.
import type { ConnectionConfig, Driver } from "./types";
import { api, queryOne } from "./api";
import { qualifiedName, quoteIdent, quoteLiteral, sessionDb } from "./dialect";

export interface Field {
  /** Local identity, stable across renames; matches the loaded field. */
  key: string;
  name: string;
  type: string;
  length: string;
  scale: string;
  notNull: boolean;
  autoInc: boolean;
  /** SQL expression, e.g. `0`, `'text'`, `CURRENT_TIMESTAMP`; "" = none. */
  default: string;
  comment: string;
  /** Position in the primary key, 0 = not part of it. */
  pk: number;
  // Kept as loaded so they survive a re-definition; not editable here.
  collation?: string;
  generated?: string;
  generatedKind?: string;
  onUpdate?: string;
  identity?: string;
}

export type IndexKind = "INDEX" | "UNIQUE" | "FULLTEXT";

export interface Index {
  key: string;
  name: string;
  kind: IndexKind;
  /** Column names, optionally with a MySQL prefix length `(10)` and/or ` DESC`. */
  columns: string[];
  /** Backed by a UNIQUE constraint rather than a plain index. */
  constraint: boolean;
  /** Expression, partial or otherwise special: kept or dropped, not edited. */
  locked: boolean;
  def?: string;
}

export interface SqliteFk {
  from: string[];
  table: string;
  to: (string | null)[];
  onUpdate: string;
  onDelete: string;
}

export interface Design {
  table: string;
  fields: Field[];
  indexes: Index[];
  pkName: string | null;
  /** MySQL / MariaDB: the table's next AUTO_INCREMENT value ("" = not set). */
  autoIncrement?: string;
  sqlite?: { fks: SqliteFk[]; triggers: string[]; hasChecks: boolean; fkOn: boolean };
}

export interface Target {
  d: Driver;
  db: string;
  /** PostgreSQL / SQL Server schema; ignored elsewhere. */
  schema: string | null;
}

export interface Plan {
  statements: string[];
  /** Must be fixed before saving. */
  problems: string[];
  notes: string[];
  /** Data that saving would delete; asked about before running. */
  destructive: string[];
}

let seq = 0;
export const newKey = () => `k${++seq}`;

// ------------------------------------------------------------------ types

export const TYPE_SUGGESTIONS: Record<Driver, string[]> = {
  mysql: ["int", "bigint", "smallint", "tinyint", "mediumint", "int unsigned", "bigint unsigned", "decimal", "float", "double", "bit", "boolean",
    "char", "varchar", "tinytext", "text", "mediumtext", "longtext", "binary", "varbinary", "blob", "mediumblob", "longblob",
    "date", "datetime", "timestamp", "time", "year", "json", "enum", "set"],
  mariadb: [],
  postgres: ["integer", "bigint", "smallint", "numeric", "real", "double precision", "boolean", "varchar", "character varying", "character", "text",
    "bytea", "date", "timestamp", "timestamp with time zone", "time", "interval", "uuid", "json", "jsonb", "inet", "serial", "bigserial"],
  mssql: ["int", "bigint", "smallint", "tinyint", "bit", "decimal", "numeric", "money", "float", "real", "char", "varchar", "nchar", "nvarchar",
    "text", "ntext", "binary", "varbinary", "date", "datetime", "datetime2", "datetimeoffset", "smalldatetime", "time", "uniqueidentifier", "xml"],
  oracle: ["NUMBER", "INTEGER", "FLOAT", "BINARY_DOUBLE", "VARCHAR2", "NVARCHAR2", "CHAR", "NCHAR", "CLOB", "NCLOB", "BLOB", "RAW",
    "DATE", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE", "INTERVAL DAY TO SECOND"],
  sqlite: ["INTEGER", "TEXT", "REAL", "NUMERIC", "BLOB", "VARCHAR", "BOOLEAN", "DATETIME"],
};
TYPE_SUGGESTIONS.mariadb = TYPE_SUGGESTIONS.mysql;

/** Length to fill in when a type that needs one is picked. */
export function defaultLength(d: Driver, type: string): { length: string; scale: string } | null {
  const t = type.trim().toLowerCase();
  if (/^(n?varchar2?|character varying|varbinary)$/.test(t)) return { length: "255", scale: "" };
  if (/^(n?char|character|binary|raw)$/.test(t) && d !== "postgres") return { length: d === "oracle" && t === "raw" ? "16" : "1", scale: "" };
  if (/^(decimal|numeric)$/.test(t) && d !== "postgres") return { length: d === "mssql" ? "18" : "10", scale: "2" };
  return null;
}

const NUMERIC_BASE = /^(decimal|numeric|number|float|double|real|dec|fixed)$/i;

/** Splits `varchar(100)`, `decimal(10,2) unsigned`, `timestamp(6) with time zone`. */
export function parseType(full: string): { type: string; length: string; scale: string } {
  const m = full.trim().match(/^([^(]*?)\s*\((.*)\)\s*([^()]*)$/s);
  if (!m) return { type: full.trim().replace(/\s+/g, " "), length: "", scale: "" };
  const base = m[1].trim();
  const params = (m[2] ?? "").trim();
  const rest = (m[3] ?? "").trim();
  const type = rest ? (rest.startsWith("[") ? base + rest : `${base} ${rest}`) : base;
  if (NUMERIC_BASE.test(base) && params.includes(",")) {
    const [a, b] = params.split(",");
    return { type, length: a.trim(), scale: b.trim() };
  }
  return { type, length: params, scale: "" };
}

/** Puts length/scale back: `varchar(100)`, `int(10) unsigned`, `timestamp(3) with time zone`. */
export function typeSql(f: { type: string; length: string; scale: string }): string {
  const type = f.type.trim();
  const len = f.length.trim();
  const scale = f.scale.trim();
  if (!len && !scale) return type;
  const params = scale ? `${len || "*"},${scale}` : len;
  const m = type.match(/^([^\s[]+(?:\s+(?:varying|precision))?)(.*)$/i);
  return m ? `${m[1]}(${params})${m[2]}` : `${type}(${params})`;
}

// ------------------------------------------------------------------ loading

const truthy = (v: string | null | undefined) => !!v && /^(1|t|true|yes|y)$/i.test(v.trim());

/** Strips the redundant outer parentheses SQL Server stores around defaults: `((0))` -> `0`. */
function stripParens(s: string): string {
  let v = s.trim();
  for (;;) {
    if (!v.startsWith("(") || !v.endsWith(")")) return v;
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < v.length; i++) {
      const c = v[i];
      if (c === "'") quoted = !quoted;
      if (quoted) continue;
      if (c === "(") depth++;
      if (c === ")") depth--;
      if (depth === 0 && i < v.length - 1) return v; // the first "(" closes early
    }
    v = v.slice(1, -1).trim();
  }
}

/** Index column entry `name(10) DESC` -> `name`. */
export const indexColumnName = (entry: string) => entry.replace(/\s+(ASC|DESC)$/i, "").replace(/\(\d+\)$/, "").trim();

export function emptyField(d: Driver, name = "", first = false): Field {
  if (first) {
    const type = { mysql: "int", mariadb: "int", postgres: "integer", mssql: "int", oracle: "NUMBER", sqlite: "INTEGER" }[d];
    return { key: newKey(), name: "id", type, length: "", scale: "", notNull: true, autoInc: true, default: "", comment: "", pk: 1 };
  }
  return { key: newKey(), name, type: "", length: "", scale: "", notNull: false, autoInc: false, default: "", comment: "", pk: 0 };
}

export function newDesign(d: Driver): Design {
  return { table: "", fields: [emptyField(d, "", true)], indexes: [], pkName: null, sqlite: d === "sqlite" ? { fks: [], triggers: [], hasChecks: false, fkOn: false } : undefined };
}

export async function loadDesign(conn: ConnectionConfig, db: string, schema: string | null, table: string): Promise<Design> {
  const d = conn.driver;
  const sdb = sessionDb(d, db);
  const rows = async (sql: string) => (await queryOne(conn.id, sdb, sql)).rows;
  /** Tries each query in turn: older servers lack some catalog columns. */
  const firstOk = async (sqls: string[]) => {
    let err: unknown;
    for (const s of sqls) {
      try {
        return await rows(s);
      } catch (e) {
        err = e;
      }
    }
    throw err;
  };
  const lit = (s: string) => quoteLiteral(d, s);
  const pkFrom = (names: string[], fields: Field[]) =>
    names.forEach((n, i) => {
      const f = fields.find((x) => x.name === n);
      if (f) f.pk = i + 1;
    });

  switch (d) {
    case "mysql":
    case "mariadb": {
      const where = `TABLE_SCHEMA = ${lit(db)} AND TABLE_NAME = ${lit(table)}`;
      const mariadb = /mariadb/i.test((await rows("SELECT VERSION()"))[0]?.[0] ?? "");
      const tcoll = (await rows(`SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE ${where}`))[0]?.[0] ?? "";
      const base = "COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, COLLATION_NAME, DATA_TYPE";
      const cols = await firstOk([
        `SELECT ${base}, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE ${where} ORDER BY ORDINAL_POSITION`,
        `SELECT ${base}, NULL FROM information_schema.COLUMNS WHERE ${where} ORDER BY ORDINAL_POSITION`,
      ]);
      const fields: Field[] = cols.map((r) => {
        const extra = r[4] ?? "";
        const dtype = (r[7] ?? "").toLowerCase();
        const gen = extra.match(/\b(virtual|stored|persistent) generated\b/i);
        const upd = extra.match(/on update (.+)$/i);
        const raw = r[3];
        let def = "";
        if (raw !== null && !gen) {
          if (mariadb) def = raw === "NULL" ? "" : raw;
          else if (/^current_timestamp(\(\d*\))?$/i.test(raw)) def = raw;
          else if (/default_generated/i.test(extra)) def = `(${raw})`;
          else if (/int|decimal|numeric|float|double|real|year/.test(dtype) && /^-?[\d.]+(e[-+]?\d+)?$/i.test(raw)) def = raw;
          else if (/^b'[01]*'$/.test(raw)) def = raw;
          else def = quoteLiteral(d, raw);
        }
        return {
          key: newKey(),
          name: r[0] ?? "",
          ...parseType(r[1] ?? ""),
          notNull: r[2] === "NO",
          autoInc: /auto_increment/i.test(extra),
          default: def,
          comment: r[5] ?? "",
          pk: 0,
          collation: r[6] && r[6] !== tcoll ? r[6] : undefined,
          generated: gen ? (r[8] ?? undefined) : undefined,
          generatedKind: gen ? (gen[1].toLowerCase() === "virtual" ? "VIRTUAL" : "STORED") : undefined,
          onUpdate: upd ? `ON UPDATE ${upd[1]}` : undefined,
        };
      });
      pkFrom((await rows(`SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE ${where} AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`)).map((r) => r[0] ?? ""), fields);
      const ixRows = await rows(
        `SELECT INDEX_NAME, NON_UNIQUE, INDEX_TYPE, COLUMN_NAME, SUB_PART, COLLATION FROM information_schema.STATISTICS WHERE ${where} AND INDEX_NAME <> 'PRIMARY' ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      );
      const indexes: Index[] = [];
      for (const r of ixRows) {
        let ix = indexes.find((x) => x.name === r[0]);
        if (!ix) {
          const t = (r[2] ?? "").toUpperCase();
          ix = { key: newKey(), name: r[0] ?? "", kind: t === "FULLTEXT" ? "FULLTEXT" : r[1] === "0" ? "UNIQUE" : "INDEX", columns: [], constraint: false, locked: t === "SPATIAL" };
          indexes.push(ix);
        }
        if (r[3] === null) ix.locked = true; // functional index part
        else ix.columns.push(r[3] + (r[4] ? `(${r[4]})` : "") + (r[5] === "D" ? " DESC" : ""));
      }
      // From SHOW CREATE TABLE: information_schema may show a cached, stale value (MySQL 8).
      const ddl = (await rows(`SHOW CREATE TABLE ${qualifiedName(d, db, null, table)}`))[0]?.[1] ?? "";
      const autoIncrement = ddl.slice(ddl.lastIndexOf(")")).match(/\bAUTO_INCREMENT=(\d+)/i)?.[1] ?? "";
      return { table, fields, indexes, pkName: null, autoIncrement };
    }

    case "postgres": {
      const reg = `(quote_ident(${lit(schema ?? "public")}) || '.' || quote_ident(${lit(table)}))::regclass`;
      const from = `FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = ${reg} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`;
      const base = "a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)";
      const cols = await firstOk([
        `SELECT ${base}, a.attidentity, col_description(a.attrelid, a.attnum), a.attgenerated ${from}`,
        `SELECT ${base}, '', col_description(a.attrelid, a.attnum), '' ${from}`,
      ]);
      const fields: Field[] = cols.map((r) => {
        const generated = r[6] === "s" ? (r[3] ?? undefined) : undefined;
        return {
          key: newKey(),
          name: r[0] ?? "",
          ...parseType(r[1] ?? ""),
          notNull: truthy(r[2]),
          autoInc: r[4] === "a" || r[4] === "d",
          identity: r[4] === "a" ? "ALWAYS" : undefined,
          default: generated ? "" : (r[3] ?? ""),
          comment: r[5] ?? "",
          pk: 0,
          generated,
        };
      });
      const pk = await rows(`SELECT con.conname, a.attname FROM pg_constraint con
CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY k(attnum, n)
JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
WHERE con.conrelid = ${reg} AND con.contype = 'p' ORDER BY k.n`);
      pkFrom(pk.map((r) => r[1] ?? ""), fields);
      const ix = await rows(`SELECT ic.relname, ix.indisunique, con.conname, pg_get_indexdef(ix.indexrelid),
  (SELECT string_agg(a.attname, ',' ORDER BY k.n) FROM unnest(ix.indkey::int2[]) WITH ORDINALITY k(attnum, n)
     JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum),
  ix.indexprs IS NOT NULL OR ix.indpred IS NOT NULL
FROM pg_index ix JOIN pg_class ic ON ic.oid = ix.indexrelid
LEFT JOIN pg_constraint con ON con.conindid = ix.indexrelid AND con.contype IN ('u', 'x')
WHERE ix.indrelid = ${reg} AND NOT ix.indisprimary ORDER BY 1`);
      const indexes: Index[] = ix.map((r) => {
        const def = r[3] ?? "";
        return {
          key: newKey(),
          name: r[0] ?? "",
          kind: truthy(r[1]) ? "UNIQUE" : "INDEX",
          columns: (r[4] ?? "").split(",").filter(Boolean),
          constraint: r[2] !== null,
          locked: truthy(r[5]) || !/USING btree/i.test(def) || /\sINCLUDE\s*\(/i.test(def),
          def,
        };
      });
      return { table, fields, indexes, pkName: pk[0]?.[0] ?? null };
    }

    case "mssql": {
      const obj = lit(qualifiedName(d, db, schema ?? "dbo", table));
      const cols = await rows(`SELECT c.name, t.name, c.max_length, c.precision, c.scale, c.is_nullable, dc.definition, c.is_identity,
  CAST(ep.value AS nvarchar(4000)), cc.definition
FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
WHERE c.object_id = OBJECT_ID(${obj}) ORDER BY c.column_id`);
      const fields: Field[] = cols.map((r) => {
        const type = r[1] ?? "";
        const t = type.toLowerCase();
        const max = Number(r[2]);
        let length = "";
        let scale = "";
        if (/^(varchar|char|varbinary|binary)$/.test(t)) length = max === -1 ? "max" : String(max);
        else if (/^(nvarchar|nchar)$/.test(t)) length = max === -1 ? "max" : String(max / 2);
        else if (/^(decimal|numeric)$/.test(t)) [length, scale] = [r[3] ?? "", r[4] ?? ""];
        else if (/^(datetime2|time|datetimeoffset)$/.test(t)) length = r[4] ?? "";
        return {
          key: newKey(),
          name: r[0] ?? "",
          type,
          length,
          scale,
          notNull: !truthy(r[5]),
          autoInc: truthy(r[7]),
          default: r[6] ? stripParens(r[6]) : "",
          comment: r[8] ?? "",
          pk: 0,
          generated: r[9] ? stripParens(r[9]) : undefined,
        };
      });
      const pk = await rows(`SELECT i.name, c.name FROM sys.indexes i
JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE i.object_id = OBJECT_ID(${obj}) AND i.is_primary_key = 1 ORDER BY ic.key_ordinal`);
      pkFrom(pk.map((r) => r[1] ?? ""), fields);
      const ix = await rows(`SELECT i.name, i.is_unique, i.is_unique_constraint, i.has_filter,
  STUFF((SELECT ',' + c.name + CASE WHEN ic.is_descending_key = 1 THEN ' DESC' ELSE '' END
    FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
    ORDER BY ic.key_ordinal FOR XML PATH('')), 1, 1, ''),
  (SELECT COUNT(*) FROM sys.index_columns ic WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 1)
FROM sys.indexes i WHERE i.object_id = OBJECT_ID(${obj}) AND i.is_primary_key = 0 AND i.type IN (1, 2) ORDER BY i.name`);
      const indexes: Index[] = ix.map((r) => ({
        key: newKey(),
        name: r[0] ?? "",
        kind: truthy(r[1]) ? "UNIQUE" : "INDEX",
        columns: (r[4] ?? "").split(",").filter(Boolean),
        constraint: truthy(r[2]),
        locked: truthy(r[3]) || Number(r[5]) > 0,
      }));
      return { table, fields, indexes, pkName: pk[0]?.[0] ?? null };
    }

    case "oracle": {
      const where = `c.owner = ${lit(db)} AND c.table_name = ${lit(table)}`;
      const from = `FROM all_tab_cols c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name
WHERE ${where} AND c.hidden_column = 'NO' ORDER BY c.column_id`;
      const base = "c.column_name, c.data_type, c.data_length, c.char_length, c.char_used, c.data_precision, c.data_scale, c.nullable";
      const cols = await firstOk([
        `SELECT ${base}, c.data_default, c.identity_column, m.comments, c.virtual_column ${from}`,
        `SELECT ${base}, c.data_default, 'NO', m.comments, c.virtual_column ${from}`,
        `SELECT ${base}, NULL, 'NO', m.comments, 'NO' ${from}`,
      ]);
      const fields: Field[] = cols.map((r) => {
        const type = r[1] ?? "";
        const t = type.toUpperCase();
        let length = "";
        let scale = "";
        if (/^(VARCHAR2|CHAR)$/.test(t)) length = r[4] === "C" ? `${r[3]} CHAR` : (r[2] ?? "");
        else if (/^(NVARCHAR2|NCHAR)$/.test(t)) length = r[3] ?? "";
        else if (t === "RAW") length = r[2] ?? "";
        else if (t === "FLOAT") length = r[5] ?? "";
        else if (t === "NUMBER") {
          if (r[5] !== null) [length, scale] = [r[5], r[6] && r[6] !== "0" ? r[6] : ""];
          else if (r[6] === "0") [length, scale] = ["*", "0"];
        }
        const identity = r[9] === "YES";
        const virtual = r[11] === "YES";
        const def = (r[8] ?? "").trim();
        return {
          key: newKey(),
          name: r[0] ?? "",
          type,
          length,
          scale,
          notNull: r[7] === "N",
          autoInc: identity,
          default: identity || virtual ? "" : def,
          comment: r[10] ?? "",
          pk: 0,
          generated: virtual ? def : undefined,
        };
      });
      const pk = await rows(`SELECT k.constraint_name, cc.column_name FROM all_constraints k
JOIN all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name AND cc.table_name = k.table_name
WHERE k.owner = ${lit(db)} AND k.table_name = ${lit(table)} AND k.constraint_type = 'P' ORDER BY cc.position`);
      pkFrom(pk.map((r) => r[1] ?? ""), fields);
      const ix = await rows(`SELECT i.index_name, i.uniqueness, i.index_type,
  (SELECT LISTAGG(ic.column_name || CASE WHEN ic.descend = 'DESC' THEN ' DESC' END, ',') WITHIN GROUP (ORDER BY ic.column_position)
     FROM all_ind_columns ic WHERE ic.index_owner = i.owner AND ic.index_name = i.index_name),
  (SELECT MAX(k.constraint_type) FROM all_constraints k WHERE k.owner = i.table_owner AND k.table_name = i.table_name
     AND k.index_name = i.index_name AND k.constraint_type IN ('P', 'U'))
FROM all_indexes i WHERE i.table_owner = ${lit(db)} AND i.table_name = ${lit(table)} AND i.index_type <> 'LOB' ORDER BY i.index_name`);
      const indexes: Index[] = ix
        .filter((r) => r[4] !== "P")
        .map((r) => ({
          key: newKey(),
          name: r[0] ?? "",
          kind: r[1] === "UNIQUE" ? "UNIQUE" : "INDEX",
          columns: (r[3] ?? "").split(",").filter(Boolean),
          constraint: r[4] === "U",
          locked: !/^NORMAL$/.test(r[2] ?? ""),
        }));
      return { table, fields, indexes, pkName: pk[0]?.[0] ?? null };
    }

    case "sqlite": {
      const sch = quoteIdent(d, db);
      const cols = await rows(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(${lit(table)}, ${lit(db)}) ORDER BY cid`);
      const createSql = (await rows(`SELECT sql FROM ${sch}.sqlite_master WHERE type = 'table' AND name = ${lit(table)}`))[0]?.[0] ?? "";
      const fields: Field[] = cols.map((r) => ({
        key: newKey(),
        name: r[0] ?? "",
        ...parseType(r[1] ?? ""),
        notNull: truthy(r[2]),
        autoInc: false,
        default: r[3] ?? "",
        comment: "",
        pk: Number(r[4] ?? 0),
      }));
      const pks = fields.filter((f) => f.pk > 0);
      if (pks.length === 1 && /AUTOINCREMENT/i.test(createSql)) pks[0].autoInc = true;
      const masterIx = new Map((await rows(`SELECT name, sql FROM ${sch}.sqlite_master WHERE type = 'index' AND tbl_name = ${lit(table)}`)).map((r) => [r[0] ?? "", r[1]]));
      const indexes: Index[] = [];
      for (const r of await rows(`SELECT name, "unique", origin, partial FROM pragma_index_list(${lit(table)}, ${lit(db)})`)) {
        if (r[2] === "pk") continue;
        const name = r[0] ?? "";
        const parts = (await rows(`SELECT name FROM pragma_index_info(${lit(name)}, ${lit(db)}) ORDER BY seqno`)).map((x) => x[0]);
        const auto = r[2] === "u";
        const columns = parts.filter((x): x is string => x !== null);
        indexes.push({
          key: newKey(),
          // Indexes made by a UNIQUE constraint have reserved names; give them a usable one.
          name: auto ? `${table}_${columns.join("_")}_key` : name,
          kind: truthy(r[1]) ? "UNIQUE" : "INDEX",
          columns,
          constraint: auto,
          locked: truthy(r[3]) || parts.includes(null),
          def: masterIx.get(name) ?? undefined,
        });
      }
      const fkRows = await rows(`SELECT id, "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list(${lit(table)}, ${lit(db)}) ORDER BY id, seq`);
      const fks: SqliteFk[] = [];
      for (const r of fkRows) {
        let fk = fks[Number(r[0])];
        if (!fk) fk = fks[Number(r[0])] = { from: [], table: r[1] ?? "", to: [], onUpdate: r[4] ?? "NO ACTION", onDelete: r[5] ?? "NO ACTION" };
        fk.from.push(r[2] ?? "");
        fk.to.push(r[3]);
      }
      const triggers = (await rows(`SELECT sql FROM ${sch}.sqlite_master WHERE type = 'trigger' AND tbl_name = ${lit(table)}`)).map((r) => r[0] ?? "").filter(Boolean);
      const fkOn = truthy((await rows("PRAGMA foreign_keys"))[0]?.[0]);
      return {
        table,
        fields,
        indexes,
        pkName: null,
        sqlite: { fks: fks.filter(Boolean), triggers, hasChecks: /\bCHECK\s*\(/i.test(createSql), fkOn },
      };
    }
  }
}

// ------------------------------------------------------------------ SQL

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const pkOf = (fields: Field[]) => fields.filter((f) => f.pk > 0).sort((a, b) => a.pk - b.pk);

export function typeChanged(o: Field, f: Field) {
  return norm(typeSql(o)) !== norm(typeSql(f));
}

export function fieldChanged(o: Field, f: Field) {
  return (
    o.name !== f.name ||
    typeChanged(o, f) ||
    o.notNull !== f.notNull ||
    o.autoInc !== f.autoInc ||
    o.default.trim() !== f.default.trim() ||
    o.comment !== f.comment
  );
}

function clean(design: Design): Design {
  return {
    ...design,
    table: design.table.trim(),
    fields: design.fields.map((f) => ({ ...f, name: f.name.trim(), type: f.type.trim(), default: f.default.trim() })),
    indexes: design.indexes.map((i) => ({ ...i, name: i.name.trim() })),
  };
}

export function designSql(t: Target, origIn: Design | null, curIn: Design): Plan {
  const d = t.d;
  const cur = clean(curIn);
  const orig = origIn ? clean(origIn) : null;
  const q = (n: string) => quoteIdent(d, n);
  const lit = (s: string) => quoteLiteral(d, s);
  const schema = t.schema ?? (d === "mssql" ? "dbo" : d === "postgres" ? "public" : null);
  const tq = (name: string) => qualifiedName(d, t.db, schema, name);
  const problems: string[] = [];
  const notes: string[] = [];
  const destructive: string[] = [];
  const isMy = d === "mysql" || d === "mariadb";

  // ---- validation
  if (!cur.table) problems.push("Enter a table name.");
  if (!cur.fields.length) problems.push("A table needs at least one field.");
  const names = new Set<string>();
  cur.fields.forEach((f, i) => {
    if (!f.name) problems.push(`Field ${i + 1} has no name.`);
    else if (names.has(f.name.toLowerCase())) problems.push(`There are two fields named “${f.name}”.`);
    names.add(f.name.toLowerCase());
    if (!f.type && !f.generated && d !== "sqlite") problems.push(`Field “${f.name || i + 1}” has no type.`);
  });
  const ai = cur.fields.filter((f) => f.autoInc);
  const pk = pkOf(cur.fields);
  if (ai.length > 1 && d !== "postgres") problems.push("Only one field can auto-increment.");
  if (isMy && ai[0] && !ai[0].pk && !cur.indexes.some((ix) => ix.columns[0] && indexColumnName(ix.columns[0]) === ai[0].name))
    problems.push(`Auto-increment field “${ai[0].name}” must be in the primary key (or first in an index).`);
  if (d === "sqlite" && ai[0] && !(pk.length === 1 && pk[0] === ai[0] && /^integer$/i.test(ai[0].type)))
    problems.push("In SQLite, auto increment needs a single INTEGER primary key field.");
  const autoInc = isMy ? (cur.autoIncrement ?? "").trim() : "";
  if (autoInc && !/^\d+$/.test(autoInc)) problems.push("Auto increment must be a whole number.");
  /** MySQL: sets the next AUTO_INCREMENT value when it was changed. */
  const autoIncSql = (table: string) =>
    autoInc && /^\d+$/.test(autoInc) && autoInc !== (orig?.autoIncrement ?? "") ? `ALTER TABLE ${tq(table)} AUTO_INCREMENT = ${autoInc}` : null;
  const ixNames = new Set<string>();
  cur.indexes.forEach((ix, i) => {
    if (!ix.name) problems.push(`Index ${i + 1} has no name.`);
    else if (ixNames.has(ix.name.toLowerCase())) problems.push(`There are two indexes named “${ix.name}”.`);
    ixNames.add(ix.name.toLowerCase());
    if (!ix.locked && !ix.columns.length) problems.push(`Index “${ix.name || i + 1}” has no columns.`);
    for (const c of ix.columns) if (!names.has(indexColumnName(c).toLowerCase())) problems.push(`Index “${ix.name}” uses “${indexColumnName(c)}”, which is not a field.`);
  });

  // ---- shared pieces
  const colRef = (entry: string) => {
    const m = entry.match(/^(.*?)(\(\d+\))?(\s+(?:ASC|DESC))?$/i)!;
    return q(m[1].trim()) + (isMy ? (m[2] ?? "") : "") + (m[3] ? m[3].toUpperCase() : "");
  };

  const colDef = (f: Field, inlinePk = false): string => {
    const c = q(f.name);
    const type = typeSql(f);
    switch (d) {
      case "mysql":
      case "mariadb": {
        let s = `${c} ${type}`;
        if (f.collation && /char|text|enum|set/i.test(f.type)) s += ` COLLATE ${f.collation}`;
        if (f.generated) s += ` GENERATED ALWAYS AS (${f.generated}) ${f.generatedKind ?? "VIRTUAL"}`;
        s += f.notNull ? " NOT NULL" : " NULL";
        if (f.default && !f.generated) s += ` DEFAULT ${f.default}`;
        if (f.autoInc) s += " AUTO_INCREMENT";
        if (f.onUpdate) s += ` ${f.onUpdate}`;
        if (f.comment) s += ` COMMENT ${lit(f.comment)}`;
        return s;
      }
      case "postgres": {
        let s = `${c} ${type}`;
        if (f.generated) s += ` GENERATED ALWAYS AS (${f.generated}) STORED`;
        if (f.autoInc) s += ` GENERATED ${f.identity ?? "BY DEFAULT"} AS IDENTITY`;
        if (f.notNull) s += " NOT NULL";
        if (f.default && !f.autoInc && !f.generated) s += ` DEFAULT ${f.default}`;
        return s;
      }
      case "mssql": {
        if (f.generated) return `${c} AS (${f.generated})`;
        let s = `${c} ${type}`;
        if (f.autoInc) s += " IDENTITY(1,1)";
        s += f.notNull ? " NOT NULL" : " NULL";
        if (f.default) s += ` DEFAULT ${f.default}`;
        return s;
      }
      case "oracle": {
        let s = `${c} ${type}`;
        if (f.generated) return `${s} GENERATED ALWAYS AS (${f.generated}) VIRTUAL`;
        if (f.autoInc) s += " GENERATED BY DEFAULT ON NULL AS IDENTITY";
        else if (f.default) s += ` DEFAULT ${f.default}`;
        if (f.notNull) s += " NOT NULL";
        return s;
      }
      case "sqlite": {
        let s = `${c} ${type}`.trimEnd();
        if (inlinePk) s += " PRIMARY KEY AUTOINCREMENT";
        if (f.notNull) s += " NOT NULL";
        if (f.default) s += ` DEFAULT ${f.default}`;
        return s;
      }
    }
  };

  const pkClause = (fields: Field[], table: string, name: string | null) => {
    const cols = pkOf(fields).map((f) => q(f.name)).join(", ");
    const cname = d === "mssql" || d === "oracle" ? (name ?? `PK_${table}`) : null;
    return `${cname ? `CONSTRAINT ${q(cname)} ` : ""}PRIMARY KEY (${cols})`;
  };

  const createIndex = (ix: Index, table: string): string | null => {
    if (ix.locked) return ix.def ?? null;
    const kind = ix.kind === "UNIQUE" ? "UNIQUE " : ix.kind === "FULLTEXT" ? "FULLTEXT " : "";
    const name = d === "oracle" || d === "sqlite" ? `${q(t.db)}.${q(ix.name)}` : q(ix.name);
    const on = d === "sqlite" ? q(table) : tq(table);
    return `CREATE ${kind}INDEX ${name} ON ${on} (${ix.columns.map(colRef).join(", ")})`;
  };

  const dropIndex = (ix: Index, table: string): string => {
    if (ix.constraint && d !== "sqlite" && !isMy) return `ALTER TABLE ${tq(table)} DROP CONSTRAINT ${q(ix.name)}`;
    switch (d) {
      case "postgres":
        return `DROP INDEX ${q(schema!)}.${q(ix.name)}`;
      case "mssql":
        return `DROP INDEX ${q(ix.name)} ON ${tq(table)}`;
      case "oracle":
      case "sqlite":
        return `DROP INDEX ${q(t.db)}.${q(ix.name)}`;
      default:
        return `DROP INDEX ${q(ix.name)} ON ${tq(table)}`;
    }
  };

  const mssqlProp = (proc: "add" | "update" | "drop", table: string, col: string, value?: string) =>
    `EXEC sys.sp_${proc}extendedproperty @name = N'MS_Description'${value !== undefined ? `, @value = ${lit(value)}` : ""}, ` +
    `@level0type = N'SCHEMA', @level0name = ${lit(schema!)}, @level1type = N'TABLE', @level1name = ${lit(table)}, ` +
    `@level2type = N'COLUMN', @level2name = ${lit(col)}`;

  const commentSql = (table: string, col: string, before: string, after: string): string | null => {
    if (before === after) return null;
    if (d === "postgres") return `COMMENT ON COLUMN ${tq(table)}.${q(col)} IS ${after ? lit(after) : "NULL"}`;
    if (d === "oracle") return `COMMENT ON COLUMN ${tq(table)}.${q(col)} IS ${lit(after)}`;
    if (d === "mssql") return after ? mssqlProp(before ? "update" : "add", table, col, after) : mssqlProp("drop", table, col);
    return null; // MySQL keeps comments in the column definition; SQLite has none
  };

  const tx = (stmts: string[]): string[] => {
    if (stmts.length < 2) return stmts;
    if (d === "postgres") return ["BEGIN", ...stmts, "COMMIT"];
    if (d === "mssql") return ["BEGIN TRANSACTION", ...stmts, "COMMIT TRANSACTION"];
    return stmts;
  };

  // ---- new table
  if (!orig) {
    const stmts: string[] = [];
    const sqliteInline = d === "sqlite" && pk.length === 1 && pk[0].autoInc;
    const lines = cur.fields.map((f) => "  " + colDef(f, sqliteInline && f === pk[0]));
    if (pk.length && !sqliteInline) lines.push("  " + pkClause(cur.fields, cur.table, null));
    stmts.push(`CREATE TABLE ${tq(cur.table)} (\n${lines.join(",\n")}\n)`);
    for (const ix of cur.indexes) {
      const s = createIndex(ix, cur.table);
      if (s) stmts.push(s);
    }
    for (const f of cur.fields) {
      const s = f.comment ? commentSql(cur.table, f.name, "", f.comment) : null;
      if (s) stmts.push(s);
    }
    const ai = autoIncSql(cur.table);
    if (ai) stmts.push(ai);
    return { statements: problems.length ? [] : tx(stmts), problems, notes, destructive };
  }

  // ---- changes to an existing table
  const T = tq(orig.table);
  const origBy = new Map(orig.fields.map((f) => [f.key, f]));
  const curKeys = new Set(cur.fields.map((f) => f.key));
  const kept = cur.fields.filter((f) => origBy.has(f.key));
  const added = cur.fields.filter((f) => !origBy.has(f.key));
  const dropped = orig.fields.filter((f) => !curKeys.has(f.key));
  const rename = new Map(kept.map((f) => [origBy.get(f.key)!.name, f.name]));
  const pkChanged = pkOf(orig.fields).map((f) => f.key).join() !== pk.map((f) => f.key).join();
  const tableRenamed = orig.table !== cur.table;

  dropped.forEach((f) => destructive.push(`field “${f.name}” and its data`));
  kept.forEach((f) => {
    const o = origBy.get(f.key)!;
    if (typeChanged(o, f)) notes.push(`“${f.name}”: ${typeSql(o)} → ${typeSql(f)} converts existing values; it fails or truncates if they don't fit.`);
  });

  // Indexes, compared after following column renames.
  const ixSig = (ix: Index, map?: Map<string, string>) =>
    `${ix.name}|${ix.kind}|${ix.columns.map((c) => (map ? c.replace(indexColumnName(c), map.get(indexColumnName(c)) ?? indexColumnName(c)) : c)).join(",")}`;
  const curIx = new Map(cur.indexes.map((i) => [i.key, i]));
  const origIx = new Map(orig.indexes.map((i) => [i.key, i]));
  const ixDrop = orig.indexes.filter((o) => {
    const c = curIx.get(o.key);
    return !c || ixSig(o, rename) !== ixSig(c);
  });
  const ixAdd = cur.indexes.filter((c) => {
    const o = origIx.get(c.key);
    return !o || ixSig(o, rename) !== ixSig(c);
  });
  for (const ix of orig.indexes) {
    const c = curIx.get(ix.key);
    if (!c) continue;
    const gone = ix.columns.map(indexColumnName).filter((n) => dropped.some((f) => f.name === n));
    if (gone.length) problems.push(`Index “${ix.name}” uses removed field “${gone[0]}”: delete the index or remove it from the index.`);
  }
  for (const ix of ixAdd) if (ix.locked && origIx.has(ix.key) && !ix.def) problems.push(`Index “${ix.name}” can't be changed here; drop it and create a new one.`);

  const stmts: string[] = [];

  if (isMy) {
    const clauses: string[] = [];
    if (pkChanged && pkOf(orig.fields).length) clauses.push("DROP PRIMARY KEY");
    for (const ix of ixDrop) clauses.push(`DROP INDEX ${q(ix.name)}`);
    for (const f of dropped) clauses.push(`DROP COLUMN ${q(f.name)}`);
    const expected = [...orig.fields.filter((f) => curKeys.has(f.key)).map((f) => f.key), ...added.map((f) => f.key)];
    const firstMoved = cur.fields.findIndex((f, i) => f.key !== expected[i]);
    cur.fields.forEach((f, i) => {
      const o = origBy.get(f.key);
      const pos = firstMoved >= 0 && i >= firstMoved ? (i === 0 ? " FIRST" : ` AFTER ${q(cur.fields[i - 1].name)}`) : "";
      if (!o) clauses.push(`ADD COLUMN ${colDef(f)}${pos}`);
      else if (fieldChanged(o, f) || pos) clauses.push(`CHANGE COLUMN ${q(o.name)} ${colDef(f)}${pos}`);
    });
    if (pkChanged && pk.length) clauses.push(`ADD PRIMARY KEY (${pk.map((f) => q(f.name)).join(", ")})`);
    for (const ix of ixAdd) {
      if (ix.locked) continue;
      const kind = ix.kind === "UNIQUE" ? "UNIQUE " : ix.kind === "FULLTEXT" ? "FULLTEXT " : "";
      clauses.push(`ADD ${kind}INDEX ${q(ix.name)} (${ix.columns.map(colRef).join(", ")})`);
    }
    if (clauses.length) stmts.push(`ALTER TABLE ${T}\n  ${clauses.join(",\n  ")}`);
    if (tableRenamed) stmts.push(`RENAME TABLE ${T} TO ${tq(cur.table)}`);
    const aiStmt = autoIncSql(cur.table);
    if (aiStmt) stmts.push(aiStmt);
    return { statements: problems.length ? [] : stmts, problems, notes, destructive };
  }

  if (d === "postgres") {
    for (const ix of ixDrop) stmts.push(dropIndex(ix, orig.table));
    if (pkChanged && orig.pkName) stmts.push(`ALTER TABLE ${T} DROP CONSTRAINT ${q(orig.pkName)}`);
    for (const f of dropped) stmts.push(`ALTER TABLE ${T} DROP COLUMN ${q(f.name)}`);
    for (const f of kept) {
      const o = origBy.get(f.key)!;
      if (o.name !== f.name) stmts.push(`ALTER TABLE ${T} RENAME COLUMN ${q(o.name)} TO ${q(f.name)}`);
    }
    for (const f of kept) {
      const o = origBy.get(f.key)!;
      const c = q(f.name);
      const acts: string[] = [];
      if (f.generated && fieldChanged({ ...o, name: f.name, comment: f.comment }, f)) {
        problems.push(`Generated field “${f.name}” can't be changed here.`);
        continue;
      }
      if (typeChanged(o, f)) acts.push(`ALTER COLUMN ${c} TYPE ${typeSql(f)} USING ${c}::${typeSql(f)}`);
      if (o.autoInc && !f.autoInc) acts.push(`ALTER COLUMN ${c} DROP IDENTITY IF EXISTS`);
      if (!f.autoInc && o.default !== f.default) acts.push(f.default ? `ALTER COLUMN ${c} SET DEFAULT ${f.default}` : `ALTER COLUMN ${c} DROP DEFAULT`);
      if (f.autoInc && !o.autoInc && o.default) acts.push(`ALTER COLUMN ${c} DROP DEFAULT`);
      if (o.notNull !== f.notNull) acts.push(`ALTER COLUMN ${c} ${f.notNull ? "SET" : "DROP"} NOT NULL`);
      if (f.autoInc && !o.autoInc) acts.push(`ALTER COLUMN ${c} ADD GENERATED BY DEFAULT AS IDENTITY`);
      if (acts.length) stmts.push(`ALTER TABLE ${T}\n  ${acts.join(",\n  ")}`);
      if (f.autoInc && !o.autoInc)
        stmts.push(`SELECT setval(pg_get_serial_sequence(${lit(T)}, ${lit(f.name)}), COALESCE(MAX(${c}), 0) + 1, false) FROM ${T}`);
    }
    for (const f of added) stmts.push(`ALTER TABLE ${T} ADD COLUMN ${colDef(f)}`);
    if (pkChanged && pk.length) stmts.push(`ALTER TABLE ${T} ADD PRIMARY KEY (${pk.map((f) => q(f.name)).join(", ")})`);
    for (const ix of ixAdd) {
      const s = createIndex(ix, orig.table);
      if (s) stmts.push(s);
    }
    for (const f of cur.fields) {
      const s = commentSql(orig.table, f.name, origBy.get(f.key)?.comment ?? "", f.comment);
      if (s) stmts.push(s);
    }
    if (tableRenamed) stmts.push(`ALTER TABLE ${T} RENAME TO ${q(cur.table)}`);
    if (kept.some((f) => origBy.get(f.key)!.notNull !== f.notNull || typeChanged(origBy.get(f.key)!, f)) || pkChanged)
      notes.push("Runs in one transaction: if any statement fails, nothing is changed.");
    return { statements: problems.length ? [] : tx(stmts), problems, notes, destructive };
  }

  if (d === "mssql") {
    const objLit = lit(T);
    const altered = kept.filter((f) => {
      const o = origBy.get(f.key)!;
      return typeChanged(o, f) || o.notNull !== f.notNull;
    });
    const alteredOrig = new Set(altered.map((f) => origBy.get(f.key)!.name));
    // SQL Server won't alter a column that an index or the primary key uses: rebuild those around it.
    const ixRebuild = orig.indexes.filter((ix) => curIx.has(ix.key) && !ixDrop.includes(ix) && ix.columns.some((c) => alteredOrig.has(indexColumnName(c))));
    for (const ix of ixRebuild) if (ix.locked) problems.push(`Index “${ix.name}” uses a field you changed and can't be rebuilt here; drop it first.`);
    const allDrop = [...ixDrop, ...ixRebuild];
    const allAdd = [...ixAdd, ...ixRebuild.map((ix) => curIx.get(ix.key)!)];
    const pkRebuild = pkChanged || pkOf(orig.fields).some((f) => alteredOrig.has(f.name));
    const dropDefault = (col: string) =>
      `DECLARE @df sysname = (SELECT dc.name FROM sys.default_constraints dc JOIN sys.columns c ON c.default_object_id = dc.object_id\n` +
      `  WHERE c.object_id = OBJECT_ID(${objLit}) AND c.name = ${lit(col)});\n` +
      `IF @df IS NOT NULL EXEC(N'ALTER TABLE ${T.replace(/'/g, "''")} DROP CONSTRAINT ' + QUOTENAME(@df))`;

    for (const ix of allDrop) stmts.push(dropIndex(ix, orig.table));
    if (pkRebuild && orig.pkName) stmts.push(`ALTER TABLE ${T} DROP CONSTRAINT ${q(orig.pkName)}`);
    for (const f of dropped) {
      if (f.default) stmts.push(dropDefault(f.name));
      stmts.push(`ALTER TABLE ${T} DROP COLUMN ${q(f.name)}`);
    }
    const readd: Field[] = [];
    for (const f of kept) {
      const o = origBy.get(f.key)!;
      if (o.autoInc !== f.autoInc) problems.push(`SQL Server can't add or remove IDENTITY on existing field “${f.name}”; add a new field instead.`);
      if (f.generated && (typeChanged(o, f) || o.notNull !== f.notNull)) problems.push(`Computed field “${f.name}” can't be changed here.`);
      if (o.default && (o.default !== f.default || typeChanged(o, f))) stmts.push(dropDefault(o.name));
      if (f.default && (o.default !== f.default || typeChanged(o, f))) readd.push(f);
    }
    for (const f of kept) {
      const o = origBy.get(f.key)!;
      if (o.name !== f.name) stmts.push(`EXEC sp_rename ${lit(`${T}.${q(o.name)}`)}, ${lit(f.name)}, N'COLUMN'`);
    }
    for (const f of altered) if (!f.generated) stmts.push(`ALTER TABLE ${T} ALTER COLUMN ${q(f.name)} ${typeSql(f)} ${f.notNull ? "NOT NULL" : "NULL"}`);
    for (const f of readd) stmts.push(`ALTER TABLE ${T} ADD DEFAULT ${f.default} FOR ${q(f.name)}`);
    for (const f of added) stmts.push(`ALTER TABLE ${T} ADD ${colDef(f)}`);
    if (pkRebuild && pk.length) stmts.push(`ALTER TABLE ${T} ADD ${pkClause(cur.fields, cur.table, orig.pkName)}`);
    for (const ix of allAdd) {
      const s = createIndex(ix, orig.table);
      if (s) stmts.push(s);
    }
    for (const f of cur.fields) {
      const s = commentSql(orig.table, f.name, origBy.get(f.key)?.comment ?? "", f.comment);
      if (s) stmts.push(s);
    }
    if (tableRenamed) stmts.push(`EXEC sp_rename ${lit(T)}, ${lit(cur.table)}`);
    if (stmts.length > 1) notes.push("Runs in one transaction: if any statement fails, nothing is changed.");
    return { statements: problems.length ? [] : tx(stmts), problems, notes, destructive };
  }

  if (d === "oracle") {
    for (const ix of ixDrop) stmts.push(dropIndex(ix, orig.table));
    if (pkChanged && pkOf(orig.fields).length) stmts.push(`ALTER TABLE ${T} DROP PRIMARY KEY`);
    for (const f of dropped) stmts.push(`ALTER TABLE ${T} DROP COLUMN ${q(f.name)}`);
    for (const f of kept) {
      const o = origBy.get(f.key)!;
      if (o.name !== f.name) stmts.push(`ALTER TABLE ${T} RENAME COLUMN ${q(o.name)} TO ${q(f.name)}`);
    }
    for (const f of kept) {
      const o = origBy.get(f.key)!;
      const c = q(f.name);
      if (!o.autoInc && f.autoInc) problems.push(`Oracle can't turn existing field “${f.name}” into an identity; add a new field instead.`);
      if (o.autoInc && !f.autoInc) stmts.push(`ALTER TABLE ${T} MODIFY ${c} DROP IDENTITY`);
      if (f.generated && fieldChanged({ ...o, name: f.name, comment: f.comment }, f)) problems.push(`Virtual field “${f.name}” can't be changed here.`);
      const parts: string[] = [];
      if (typeChanged(o, f)) parts.push(typeSql(f));
      if (!f.autoInc && o.default !== f.default) parts.push(`DEFAULT ${f.default || "NULL"}`);
      if (o.notNull !== f.notNull) parts.push(f.notNull ? "NOT NULL" : "NULL");
      if (parts.length) stmts.push(`ALTER TABLE ${T} MODIFY (${c} ${parts.join(" ")})`);
    }
    for (const f of added) stmts.push(`ALTER TABLE ${T} ADD (${colDef(f)})`);
    if (pkChanged && pk.length) stmts.push(`ALTER TABLE ${T} ADD ${pkClause(cur.fields, cur.table, orig.pkName)}`);
    for (const ix of ixAdd) {
      const s = createIndex(ix, orig.table);
      if (s) stmts.push(s);
    }
    for (const f of cur.fields) {
      const s = commentSql(orig.table, f.name, origBy.get(f.key)?.comment ?? "", f.comment);
      if (s) stmts.push(s);
    }
    if (tableRenamed) stmts.push(`ALTER TABLE ${T} RENAME TO ${q(cur.table)}`);
    if (stmts.length > 1) notes.push("Oracle commits each statement on its own: if one fails, the ones before it stay applied.");
    return { statements: problems.length ? [] : stmts, problems, notes, destructive };
  }

  // ---- SQLite: rename/add in place when possible, otherwise rebuild the table.
  const expected = [...orig.fields.filter((f) => curKeys.has(f.key)).map((f) => f.key), ...added.map((f) => f.key)];
  const sameOrder = cur.fields.every((f, i) => f.key === expected[i]);
  const onlyRenamed = kept.every((f) => {
    const o = origBy.get(f.key)!;
    return !typeChanged(o, f) && o.notNull === f.notNull && o.default === f.default && o.autoInc === f.autoInc;
  });
  const fast =
    onlyRenamed && sameOrder && !pkChanged && !dropped.length &&
    added.every((f) => !f.pk && !f.autoInc && !(f.notNull && !f.default)) &&
    ixDrop.every((ix) => !ix.constraint);

  if (fast) {
    for (const f of kept) {
      const o = origBy.get(f.key)!;
      if (o.name !== f.name) stmts.push(`ALTER TABLE ${T} RENAME COLUMN ${q(o.name)} TO ${q(f.name)}`);
    }
    for (const f of added) stmts.push(`ALTER TABLE ${T} ADD COLUMN ${colDef(f)}`);
    for (const ix of ixDrop) stmts.push(dropIndex(ix, orig.table));
    for (const ix of ixAdd) {
      const s = createIndex(ix, orig.table);
      if (s) stmts.push(s);
    }
    if (tableRenamed) stmts.push(`ALTER TABLE ${T} RENAME TO ${q(cur.table)}`);
    return { statements: problems.length ? [] : stmts, problems, notes, destructive };
  }

  const meta = orig.sqlite ?? { fks: [], triggers: [], hasChecks: false, fkOn: false };
  const tmp = `_everysql_new_${cur.table}`;
  const sqliteInline = pk.length === 1 && pk[0].autoInc;
  const lines = cur.fields.map((f) => "  " + colDef(f, sqliteInline && f === pk[0]));
  if (pk.length && !sqliteInline) lines.push("  " + pkClause(cur.fields, cur.table, null));
  for (const fk of meta.fks) {
    const from = fk.from.map((c) => rename.get(c));
    if (from.some((c) => c === undefined)) {
      notes.push(`The foreign key on (${fk.from.join(", ")}) is removed along with its field.`);
      continue;
    }
    const to = fk.to.every((c) => c) ? ` (${fk.to.map((c) => q(c!)).join(", ")})` : "";
    let s = `  FOREIGN KEY (${from.map((c) => q(c!)).join(", ")}) REFERENCES ${q(fk.table === orig.table ? cur.table : fk.table)}${to}`;
    if (fk.onUpdate && fk.onUpdate !== "NO ACTION") s += ` ON UPDATE ${fk.onUpdate}`;
    if (fk.onDelete && fk.onDelete !== "NO ACTION") s += ` ON DELETE ${fk.onDelete}`;
    lines.push(s);
  }
  if (meta.fkOn) stmts.push("PRAGMA foreign_keys = OFF");
  stmts.push("BEGIN");
  stmts.push(`CREATE TABLE ${tq(tmp)} (\n${lines.join(",\n")}\n)`);
  if (kept.length)
    stmts.push(
      `INSERT INTO ${tq(tmp)} (${kept.map((f) => q(f.name)).join(", ")})\n  SELECT ${kept.map((f) => q(origBy.get(f.key)!.name)).join(", ")} FROM ${T}`,
    );
  stmts.push(`DROP TABLE ${T}`);
  stmts.push(`ALTER TABLE ${tq(tmp)} RENAME TO ${q(cur.table)}`);
  for (const ix of cur.indexes) {
    const s = createIndex(ix, cur.table);
    if (s) stmts.push(s);
  }
  stmts.push(...meta.triggers);
  stmts.push("COMMIT");
  if (meta.fkOn) stmts.push("PRAGMA foreign_keys = ON");
  notes.push("SQLite can't change fields in place, so the table is rebuilt: a new table is created, the rows are copied over, and the old one is replaced. It all runs in one transaction.");
  if (meta.hasChecks) notes.push("CHECK constraints in the original table definition are not carried over.");
  return { statements: problems.length ? [] : stmts, problems, notes, destructive };
}

/** Runs a plan statement by statement, rolling back an open transaction on failure. */
export async function runPlan(conn: ConnectionConfig, db: string, statements: string[], onProgress?: (i: number) => void): Promise<void> {
  const d = conn.driver;
  const sdb = sessionDb(d, db);
  let inTx = false;
  for (let i = 0; i < statements.length; i++) {
    const s = statements[i];
    onProgress?.(i);
    const [r] = await api.execute(conn.id, sdb, s, { split: false });
    if (r?.error) {
      if (inTx) {
        const rollback = d === "mssql" ? "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION" : "ROLLBACK";
        await api.execute(conn.id, sdb, rollback, { split: false }).catch(() => {});
      }
      if (statements.includes("PRAGMA foreign_keys = ON")) await api.execute(conn.id, sdb, "PRAGMA foreign_keys = ON", { split: false }).catch(() => {});
      const err = new Error(`${r.error}\n\nIn statement ${i + 1} of ${statements.length}:\n${s}`) as Error & { applied: boolean };
      err.applied = !inTx && i > 0;
      throw err;
    }
    if (/^BEGIN( TRANSACTION)?$/i.test(s)) inTx = true;
    if (/^COMMIT( TRANSACTION)?$/i.test(s)) inTx = false;
  }
}
