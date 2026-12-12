import { invoke } from "@tauri-apps/api/core";
import type { ConnectionConfig, DbObject, Driver, QueryResult } from "./types";
import * as dialect from "./dialect";

export const api = {
  listConnections: () => invoke<ConnectionConfig[]>("list_connections"),
  saveConnection: (config: ConnectionConfig) => invoke<ConnectionConfig>("save_connection", { config }),
  deleteConnection: (id: string) => invoke<void>("delete_connection", { id }),
  testConnection: (config: ConnectionConfig) => invoke<string>("test_connection", { config }),
  disconnect: (id: string) => invoke<void>("disconnect", { id }),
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
