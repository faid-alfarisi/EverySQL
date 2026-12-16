import { invoke } from "@tauri-apps/api/core";
import type { ConnectionConfig, DbObject, DbRoutine, Driver, FileSummary, QueryResult } from "./types";
import * as dialect from "./dialect";

export const api = {
  listConnections: () => invoke<ConnectionConfig[]>("list_connections"),
  saveConnection: (config: ConnectionConfig) => invoke<ConnectionConfig>("save_connection", { config }),
  deleteConnection: (id: string) => invoke<void>("delete_connection", { id }),
  testConnection: (config: ConnectionConfig) => invoke<string>("test_connection", { config }),
  disconnect: (id: string) => invoke<void>("disconnect", { id }),
  cancelConnect: (id: string) => invoke<void>("cancel_connect", { id }),
  closeDatabaseSessions: (id: string, database: string) => invoke<void>("close_database_sessions", { id, database }),
  execute: (
    id: string,
    database: string | undefined,
    sql: string,
    opts: { split?: boolean; maxRows?: number } = {},
  ) =>
    invoke<QueryResult[]>("execute", {
      id,
      database: database ?? null,
      sql,
      split: opts.split ?? true,
      maxRows: opts.maxRows ?? 5000,
    }),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
  writeTextFile: (path: string, contents: string) => invoke<void>("write_text_file", { path, contents }),
  appendTextFile: (path: string, contents: string) => invoke<void>("append_text_file", { path, contents }),
  getSettings: () => invoke<Record<string, unknown> | null>("get_settings"),
  saveSettings: (settings: Record<string, unknown>) => invoke<void>("save_settings", { settings }),
  exportConnections: (path: string, ids: string[] | null, includePasswords: boolean) =>
    invoke<number>("export_connections", { path, ids, includePasswords }),
  importConnections: (path: string) => invoke<{ added: number; updated: number }>("import_connections", { path }),
  storeInfo: () => invoke<{ path: string; portableFolder: string | null; program: string }>("store_info"),
  showProgram: () => invoke<void>("show_program"),
  listFolders: () => invoke<string[]>("list_folders"),
  createFolder: (path: string) => invoke<void>("create_folder", { path }),
  renameFolder: (from: string, to: string) => invoke<void>("rename_folder", { from, to }),
  deleteFolder: (path: string) => invoke<void>("delete_folder", { path }),
  setFolder: (ids: string[], folder: string) => invoke<void>("set_folder", { ids, folder }),
  executeFile: (id: string, database: string | undefined, path: string, continueOnError: boolean) =>
    invoke<FileSummary>("execute_file", { id, database: database ?? null, path, continueOnError }),
  cancelFile: () => invoke<void>("cancel_file"),
};

/** Runs a single statement and throws if it failed. */
export async function queryOne(
  id: string,
  database: string | undefined,
  sql: string,
  maxRows = 100000,
): Promise<QueryResult> {
  const [r] = await api.execute(id, database, sql, { split: false, maxRows });
  if (!r) throw new Error("No result");
  if (r.error) throw new Error(r.error);
  return r;
}

export async function listDatabases(id: string, driver: Driver): Promise<string[]> {
  const r = await queryOne(id, undefined, dialect.listDatabasesSql(driver));
  return r.rows.map((row) => row[0] ?? "").filter(Boolean);
}

export async function listObjects(id: string, driver: Driver, database: string): Promise<DbObject[]> {
  const r = await queryOne(id, dialect.sessionDb(driver, database), dialect.listObjectsSql(driver, database));
  return r.rows.map((row) => ({
    schema: dialect.hasSchemas(driver) ? (row[0] ?? null) : null,
    name: row[1] ?? "",
    type: (row[2] ?? "").toUpperCase().includes("VIEW") ? "view" : "table",
  }));
}

export async function listRoutines(id: string, driver: Driver, database: string): Promise<DbRoutine[]> {
  const sql = dialect.listRoutinesSql(driver, database);
  if (!sql) return [];
  const r = await queryOne(id, dialect.sessionDb(driver, database), sql);
  return r.rows.map((row) => ({
    schema: dialect.hasSchemas(driver) ? (row[0] ?? null) : null,
    name: row[1] ?? "",
    type: (row[2] ?? "").toUpperCase().includes("PROC") ? "procedure" : "function",
    id: row[3] ?? undefined,
    args: row[4] ?? undefined,
  }));
}

/** The CREATE statement of a function or procedure. */
export async function routineDefinition(id: string, driver: Driver, database: string, routine: DbRoutine): Promise<string> {
  const sql = dialect.routineDdlSql(driver, database, routine);
  if (!sql) throw new Error("This database can't show the definition.");
  const r = await queryOne(id, dialect.sessionDb(driver, database), sql);
  const row = r.rows[r.rows.length - 1];
  if (!row) throw new Error("The definition is not available (no permission to see it?).");
  // MySQL/MariaDB: SHOW CREATE gives several columns; the "Create Function/Procedure" one holds it.
  const col = r.columns.findIndex((c) => /^create /i.test(c));
  const text = row[col >= 0 ? col : 0];
  if (!text) throw new Error("The definition is not available (no permission to see it?).");
  return text;
}

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
