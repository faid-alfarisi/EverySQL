// Per-database SQL: quoting, metadata queries and generated statements.
import type { Driver } from "./types";

export const DRIVERS: { id: Driver; label: string; short: string; port: number; color: string }[] = [
  { id: "mysql", label: "MySQL", short: "My", port: 3306, color: "#00758f" },
  { id: "mariadb", label: "MariaDB", short: "Ma", port: 3306, color: "#b5795a" },
  { id: "postgres", label: "PostgreSQL", short: "Pg", port: 5432, color: "#336791" },
  { id: "mssql", label: "SQL Server", short: "MS", port: 1433, color: "#cc2927" },
  { id: "oracle", label: "Oracle", short: "Or", port: 1521, color: "#e2231a" },
  { id: "sqlite", label: "SQLite", short: "SL", port: 0, color: "#0f80cc" },
];

export const driverInfo = (d: Driver) => DRIVERS.find((x) => x.id === d)!;

/** Drivers whose tree shows a schema level below the database. */
export const hasSchemas = (d: Driver) => d === "postgres" || d === "mssql";

/** What the second tree level is called. */
export const databaseLabel = (d: Driver) => (d === "oracle" ? "Schema" : "Database");

/**
 * Which database a backend session must be opened on to work inside `db`.
 * MySQL and Oracle can reach every database/schema from one session, SQLite
 * attaches them, PostgreSQL and SQL Server need a session per database.
 */
export const sessionDb = (d: Driver, db: string): string | undefined =>
  d === "postgres" || d === "mssql" ? db : undefined;

export function quoteIdent(d: Driver, name: string): string {
  switch (d) {
    case "mysql":
    case "mariadb":
      return "`" + name.replace(/`/g, "``") + "`";
    case "mssql":
      return "[" + name.replace(/]/g, "]]") + "]";
    default:
      return '"' + name.replace(/"/g, '""') + '"';
  }
}

export function quoteLiteral(d: Driver, v: string | null): string {
  if (v === null) return "NULL";
  switch (d) {
    case "mysql":
    case "mariadb":
      return "'" + v.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'";
    case "mssql":
      return "N'" + v.replace(/'/g, "''") + "'";
    default:
      return "'" + v.replace(/'/g, "''") + "'";
  }
}

const lit = (v: string) => "'" + v.replace(/'/g, "''") + "'";
const mylit = (v: string) => "'" + v.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'";

export function qualifiedName(d: Driver, db: string, schema: string | null, table: string): string {
  const q = (s: string) => quoteIdent(d, s);
  switch (d) {
    case "mysql":
    case "mariadb":
    case "oracle":
    case "sqlite":
      return `${q(db)}.${q(table)}`;
    default:
      return schema ? `${q(schema)}.${q(table)}` : q(table);
  }
}

/** Renames a table (or view) in place; `newName` stays in the same database/schema. */
export function renameTableSql(d: Driver, db: string, schema: string | null, from: string, newName: string): string {
  const old = qualifiedName(d, db, schema, from);
  switch (d) {
    case "mysql":
    case "mariadb":
      return `RENAME TABLE ${old} TO ${qualifiedName(d, db, schema, newName)}`;
    case "mssql":
      return `EXEC sp_rename ${quoteLiteral(d, schema ? `${schema}.${from}` : from)}, ${quoteLiteral(d, newName)}`;
    default:
      return `ALTER TABLE ${old} RENAME TO ${quoteIdent(d, newName)}`;
  }
}

/**
 * Empties a table and restarts its auto-increment / identity numbering where the
 * database does that (Oracle's TRUNCATE keeps identity columns counting).
 * `optional` may fail harmlessly (SQLite has no sqlite_sequence until a table uses AUTOINCREMENT).
 */
export function truncateTableSql(d: Driver, db: string, schema: string | null, table: string): { statements: string[]; optional?: string } {
  const t = qualifiedName(d, db, schema, table);
  switch (d) {
    case "postgres":
      return { statements: [`TRUNCATE TABLE ${t} RESTART IDENTITY`] };
    case "sqlite":
      return { statements: [`DELETE FROM ${t}`], optional: `DELETE FROM sqlite_sequence WHERE name = ${quoteLiteral(d, table)}` };
    default:
      return { statements: [`TRUNCATE TABLE ${t}`] };
  }
}

export function listDatabasesSql(d: Driver): string {
  switch (d) {
    case "mysql":
    case "mariadb":
      return "SHOW DATABASES";
    case "postgres":
      return "SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname";
    case "mssql":
      return "SELECT name FROM sys.databases WHERE HAS_DBACCESS(name) = 1 ORDER BY name";
    case "oracle":
      return "SELECT username FROM all_users WHERE oracle_maintained = 'N' OR username = USER ORDER BY username";
    case "sqlite":
      return "SELECT name FROM pragma_database_list ORDER BY seq";
  }
}

/** Returns rows of (schema, name, type). */
export function listObjectsSql(d: Driver, db: string): string {
  switch (d) {
    case "mysql":
    case "mariadb":
      return `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${mylit(db)} ORDER BY TABLE_NAME`;
    case "postgres":
      return `SELECT table_schema, table_name, table_type FROM information_schema.tables
WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg_toast%'
UNION ALL
SELECT schemaname, matviewname, 'VIEW' FROM pg_matviews
ORDER BY 1, 2`;
    case "mssql":
      return "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME";
    case "oracle":
      return `SELECT owner, table_name, 'TABLE' FROM all_tables WHERE owner = ${lit(db)} AND nested = 'NO' AND secondary = 'N'
UNION ALL SELECT owner, view_name, 'VIEW' FROM all_views WHERE owner = ${lit(db)}
ORDER BY 2`;
    case "sqlite":
      return `SELECT ${lit(db)}, name, type FROM ${quoteIdent(d, db)}.sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name`;
  }
}

/** Returns rows of (schema, name, FUNCTION|PROCEDURE[, oid, args]); null where the database has none (SQLite). */
export function listRoutinesSql(d: Driver, db: string): string | null {
  switch (d) {
    case "mysql":
    case "mariadb":
      return `SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${mylit(db)} ORDER BY ROUTINE_NAME`;
    case "postgres":
      return `SELECT n.nspname, p.proname, CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, p.oid::text, pg_get_function_identity_arguments(p.oid)
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.prokind IN ('f', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
  AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.objid = p.oid AND dep.deptype = 'e')
ORDER BY 1, 2`;
    case "mssql":
      return "SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE FROM INFORMATION_SCHEMA.ROUTINES ORDER BY ROUTINE_SCHEMA, ROUTINE_NAME";
    case "oracle":
      return `SELECT owner, object_name, object_type FROM all_objects WHERE owner = ${lit(db)} AND object_type IN ('FUNCTION', 'PROCEDURE') ORDER BY object_name`;
    case "sqlite":
      return null;
  }
}

/** A query whose result holds the routine's definition (see routineDefinition in api.ts). */
export function routineDdlSql(d: Driver, db: string, r: { schema: string | null; name: string; type: "function" | "procedure"; id?: string }): string | null {
  const kind = r.type === "procedure" ? "PROCEDURE" : "FUNCTION";
  switch (d) {
    case "mysql":
    case "mariadb":
      return `SHOW CREATE ${kind} ${qualifiedName(d, db, r.schema, r.name)}`;
    case "postgres":
      return r.id ? `SELECT pg_get_functiondef(${Number(r.id)}::oid)` : null;
    case "mssql":
      return `SELECT OBJECT_DEFINITION(OBJECT_ID(${quoteLiteral(d, qualifiedName(d, db, r.schema, r.name))}))`;
    case "oracle":
      return `SELECT DBMS_METADATA.GET_DDL(${lit(kind)}, ${lit(r.name)}, ${lit(db)}) FROM dual`;
    case "sqlite":
      return null;
  }
}

/** Returns rows of (Name, Type, Nullable, Default, Key). */
export function columnsSql(d: Driver, db: string, schema: string | null, table: string): string {
  switch (d) {
    case "mysql":
    case "mariadb":
      return `SELECT COLUMN_NAME AS Name, COLUMN_TYPE AS Type, IS_NULLABLE AS Nullable, COLUMN_DEFAULT AS \`Default\`,
  COLUMN_KEY AS \`Key\`, EXTRA AS Extra, COLUMN_COMMENT AS Comment
FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${mylit(db)} AND TABLE_NAME = ${mylit(table)}
ORDER BY ORDINAL_POSITION`;
    case "postgres": {
      const reg = `(quote_ident(${lit(schema ?? "public")}) || '.' || quote_ident(${lit(table)}))::regclass`;
      return `SELECT a.attname AS "Name", format_type(a.atttypid, a.atttypmod) AS "Type",
  CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS "Nullable",
  pg_get_expr(d.adbin, d.adrelid) AS "Default",
  CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY(i.indkey)) THEN 'PRI' ELSE '' END AS "Key",
  CASE WHEN a.attidentity <> '' THEN 'identity' WHEN pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%' THEN 'serial' ELSE '' END AS "Extra",
  col_description(a.attrelid, a.attnum) AS "Comment"
FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = ${reg} AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`;
    }
    case "mssql":
      return `SELECT c.COLUMN_NAME AS Name,
  c.DATA_TYPE + CASE
    WHEN c.CHARACTER_MAXIMUM_LENGTH = -1 THEN '(max)'
    WHEN c.CHARACTER_MAXIMUM_LENGTH IS NOT NULL THEN '(' + CAST(c.CHARACTER_MAXIMUM_LENGTH AS varchar(10)) + ')'
    WHEN c.DATA_TYPE IN ('decimal', 'numeric') THEN '(' + CAST(c.NUMERIC_PRECISION AS varchar(10)) + ',' + CAST(c.NUMERIC_SCALE AS varchar(10)) + ')'
    ELSE '' END AS Type,
  c.IS_NULLABLE AS Nullable, c.COLUMN_DEFAULT AS [Default],
  CASE WHEN k.COLUMN_NAME IS NOT NULL THEN 'PRI' ELSE '' END AS [Key],
  CASE WHEN COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsIdentity') = 1 THEN 'identity' ELSE '' END AS Extra
FROM INFORMATION_SCHEMA.COLUMNS c
LEFT JOIN (
  SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME
  FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
  JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA
  WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
) k ON k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME
WHERE c.TABLE_SCHEMA = ${quoteLiteral(d, schema ?? "dbo")} AND c.TABLE_NAME = ${quoteLiteral(d, table)}
ORDER BY c.ORDINAL_POSITION`;
    case "oracle":
      return `SELECT c.column_name AS "Name",
  c.data_type || CASE
    WHEN c.data_type IN ('VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR', 'RAW') THEN '(' || c.char_length || ')'
    WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL THEN '(' || c.data_precision || ',' || c.data_scale || ')'
  END AS "Type",
  CASE c.nullable WHEN 'Y' THEN 'YES' ELSE 'NO' END AS "Nullable",
  CASE WHEN EXISTS (
    SELECT 1 FROM all_constraints k JOIN all_cons_columns cc ON k.owner = cc.owner AND k.constraint_name = cc.constraint_name
    WHERE k.constraint_type = 'P' AND k.owner = c.owner AND k.table_name = c.table_name AND cc.column_name = c.column_name
  ) THEN 'PRI' END AS "Key",
  CASE WHEN c.identity_column = 'YES' THEN 'identity' END AS "Extra"
FROM all_tab_columns c WHERE c.owner = ${lit(db)} AND c.table_name = ${lit(table)}
ORDER BY c.column_id`;
    case "sqlite":
      return `SELECT name AS "Name", type AS "Type", CASE WHEN "notnull" THEN 'NO' ELSE 'YES' END AS "Nullable",
  dflt_value AS "Default", CASE WHEN pk > 0 THEN 'PRI' ELSE '' END AS "Key"
FROM pragma_table_info(${lit(table)}, ${lit(db)}) ORDER BY cid`;
  }
}

export function selectPageSql(
  d: Driver,
  table: string,
  opts: { limit: number; offset: number; where?: string; orderBy?: string },
): string {
  let sql = `SELECT * FROM ${table}`;
  if (opts.where?.trim()) sql += ` WHERE ${opts.where.trim()}`;
  const order = opts.orderBy?.trim() ? ` ORDER BY ${opts.orderBy.trim()}` : "";
  switch (d) {
    case "mssql":
      return `${sql}${order || " ORDER BY (SELECT NULL)"} OFFSET ${opts.offset} ROWS FETCH NEXT ${opts.limit} ROWS ONLY`;
    case "oracle":
      return `${sql}${order} OFFSET ${opts.offset} ROWS FETCH NEXT ${opts.limit} ROWS ONLY`;
    default:
      return `${sql}${order} LIMIT ${opts.limit} OFFSET ${opts.offset}`;
  }
}

export function countSql(table: string, where?: string): string {
  return `SELECT COUNT(*) FROM ${table}${where?.trim() ? ` WHERE ${where.trim()}` : ""}`;
}

/** A query whose first column of the last row is the object's DDL, if the database can produce it. */
export function ddlSql(
  d: Driver,
  db: string,
  schema: string | null,
  table: string,
  type: "table" | "view",
): string | null {
  switch (d) {
    case "mysql":
    case "mariadb":
      return `SHOW CREATE ${type === "view" ? "VIEW" : "TABLE"} ${qualifiedName(d, db, schema, table)}`;
    case "sqlite":
      return `SELECT sql FROM ${quoteIdent(d, db)}.sqlite_master WHERE name = ${lit(table)}`;
    case "oracle":
      return `SELECT DBMS_METADATA.GET_DDL(${lit(type === "view" ? "VIEW" : "TABLE")}, ${lit(table)}, ${lit(db)}) FROM dual`;
    case "postgres":
      return type === "view"
        ? `SELECT 'CREATE OR REPLACE VIEW ' || ${lit(qualifiedName(d, db, schema, table))} || E' AS\\n' || pg_get_viewdef((quote_ident(${lit(schema ?? "public")}) || '.' || quote_ident(${lit(table)}))::regclass, true)`
        : null;
    case "mssql":
      return type === "view"
        ? `SELECT OBJECT_DEFINITION(OBJECT_ID(${quoteLiteral(d, qualifiedName(d, db, schema, table))}))`
        : null;
  }
}

/** Builds a basic CREATE TABLE from column metadata rows (Name, Type, Nullable, Default, Key). */
export function generateCreateTable(d: Driver, qualified: string, cols: (string | null)[][]): string {
  const lines = cols.map((c) => {
    let s = `  ${quoteIdent(d, c[0] ?? "")} ${c[1] ?? ""}`;
    if (c[2] === "NO") s += " NOT NULL";
    if (c[3]) s += ` DEFAULT ${c[3]}`;
    return s;
  });
  const pk = cols.filter((c) => c[4] === "PRI").map((c) => quoteIdent(d, c[0] ?? ""));
  if (pk.length) lines.push(`  PRIMARY KEY (${pk.join(", ")})`);
  return `CREATE TABLE ${qualified} (\n${lines.join(",\n")}\n);`;
}

export function whereKey(d: Driver, key: { column: string; value: string | null }[]): string {
  return key
    .map((k) => (k.value === null ? `${quoteIdent(d, k.column)} IS NULL` : `${quoteIdent(d, k.column)} = ${quoteLiteral(d, k.value)}`))
    .join(" AND ");
}

export function updateSql(
  d: Driver,
  table: string,
  column: string,
  value: string | null,
  key: { column: string; value: string | null }[],
): string {
  return `UPDATE ${table} SET ${quoteIdent(d, column)} = ${quoteLiteral(d, value)} WHERE ${whereKey(d, key)}`;
}

export function deleteSql(d: Driver, table: string, key: { column: string; value: string | null }[]): string {
  return `DELETE FROM ${table} WHERE ${whereKey(d, key)}`;
}

export function insertSql(d: Driver, table: string, values: { column: string; value: string | null }[]): string {
  if (!values.length) {
    if (d === "mysql" || d === "mariadb") return `INSERT INTO ${table} () VALUES ()`;
    return `INSERT INTO ${table} DEFAULT VALUES`;
  }
  const cols = values.map((v) => quoteIdent(d, v.column)).join(", ");
  const vals = values.map((v) => quoteLiteral(d, v.value)).join(", ");
  return `INSERT INTO ${table} (${cols}) VALUES (${vals})`;
}
