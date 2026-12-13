import { invoke } from "@tauri-apps/api/core";
import type { ConnectionConfig, DbObject, Driver, FileSummary, QueryResult } from "./types";
import * as dialect from "./dialect";

export const api = {
  listConnections: () => invoke<ConnectionConfig[]>("list_connections"),
  saveConnection: (config: ConnectionConfig) => invoke<ConnectionConfig>("save_connection", { config }),
  deleteConnection: (id: string) => invoke<void>("delete_connection", { id }),
  testConnection: (config: ConnectionConfig) => invoke<string>("test_connection", { config }),
  disconnect: (id: string) => invoke<void>("disconnect", { id }),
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
  storeInfo: () => invoke<{ path: string; portable: boolean }>("store_info"),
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

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
