export type Driver = "mysql" | "mariadb" | "postgres" | "mssql" | "oracle" | "sqlite";

export interface ConnectionConfig {
  id: string;
  name: string;
  driver: Driver;
  host: string;
  port: number;
  user: string;
  /** Only sent when the user typed one; `""` clears the saved password. */
  password?: string;
  database: string;
  file: string;
  ssl: boolean;
  /** Client certificate (PEM) for SSL: MySQL, MariaDB, PostgreSQL. */
  sslCertFile: string;
  /** Its key (PEM); "" = the key is in the certificate file. */
  sslKeyFile: string;
  color: string;
  /** Sidebar folder path such as "Work/Clients"; "" = top level. */
  folder: string;

  /** SSH tunnel: host/port above are then as seen from the SSH server. */
  sshEnabled: boolean;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshAuth: "password" | "key";
  sshKeyFile: string;
  /** Secrets, like `password`: only sent when typed; `""` clears the saved one. */
  sshPassword?: string;
  sshPassphrase?: string;

  /** HTTP tunnel through Navicat's ntunnel_mysql.php / ntunnel_pgsql.php. */
  httpEnabled: boolean;
  httpUrl: string;
  httpBase64: boolean;
  httpUser: string;
  httpPassword?: string;
}

export type SecretField = "password" | "sshPassword" | "sshPassphrase" | "httpPassword";

export interface FileSummary {
  total: number;
  executed: number;
  failed: number;
  cancelled: boolean;
  errors: { index: number; sql: string; error: string }[];
  elapsedMs: number;
}

export interface QueryResult {
  sql: string;
  columns: string[];
  rows: (string | null)[][];
  rowsAffected: number | null;
  truncated: boolean;
  elapsedMs: number;
  error: string | null;
}

export interface DbObject {
  schema: string | null;
  name: string;
  type: "table" | "view";
}

/** A stored function or procedure. */
export interface DbRoutine {
  schema: string | null;
  name: string;
  type: "function" | "procedure";
  /** PostgreSQL: the function's oid, which tells overloads apart. */
  id?: string;
  /** PostgreSQL: the argument list, shown after the name. */
  args?: string;
}

export type Tab =
  | {
      id: string;
      kind: "query";
      title: string;
      connId?: string;
      database?: string;
      initialSql?: string;
      filePath?: string;
    }
  | {
      id: string;
      kind: "table";
      title: string;
      connId: string;
      database: string;
      schema: string | null;
      table: string;
      objectType: "table" | "view";
      dirty?: boolean;
    }
  | {
      id: string;
      kind: "design";
      title: string;
      connId: string;
      database: string;
      schema: string | null;
      /** null while designing a table that doesn't exist yet. */
      table: string | null;
      dirty?: boolean;
    };
