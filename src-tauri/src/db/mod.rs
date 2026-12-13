//! Database sessions: one live connection per (connection profile, database).

mod http;
mod mssql;
mod mysql;
mod oracle;
mod postgres;
mod sqlite;
mod ssh;
mod tls;

use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

pub type DbResult<T> = Result<T, String>;

/// How long opening a session (connect, handshake and login) may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Driver {
    Mysql,
    Mariadb,
    Postgres,
    Mssql,
    Oracle,
    Sqlite,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    pub driver: Option<Driver>,
    pub host: String,
    pub port: u16,
    pub user: String,
    /// Only travels from the UI to the backend; never stored in the JSON file
    /// unless the OS keychain is unavailable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// Default database (MySQL/PostgreSQL/SQL Server) or service name (Oracle).
    pub database: String,
    /// Database file (SQLite).
    pub file: String,
    pub ssl: bool,
    /// Client certificate (PEM) for SSL; MySQL, MariaDB and PostgreSQL.
    pub ssl_cert_file: String,
    /// Its private key (PEM); empty = the key is in the certificate file.
    pub ssl_key_file: String,
    pub color: String,
    /// Sidebar folder, "" for top level. Nested folders use "a/b".
    pub folder: String,

    // ----- SSH tunnel: the database host/port are reached from the SSH server -----
    pub ssh_enabled: bool,
    pub ssh_host: String,
    /// 0 = 22.
    pub ssh_port: u16,
    pub ssh_user: String,
    /// "password" or "key".
    pub ssh_auth: String,
    /// Private key file (OpenSSH / PEM), for `ssh_auth = "key"`.
    pub ssh_key_file: String,
    /// Secrets travel like `password`: in from the UI, out only to connect.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_passphrase: Option<String>,

    // ----- HTTP tunnel: Navicat-compatible ntunnel_mysql.php / ntunnel_pgsql.php -----
    pub http_enabled: bool,
    pub http_url: String,
    /// Send queries base64 encoded (gets past some web application firewalls).
    pub http_base64: bool,
    /// HTTP basic authentication in front of the script, if any.
    pub http_user: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_password: Option<String>,
}

/// The secret fields of a profile, by their JSON names.
pub const SECRET_FIELDS: [&str; 3] = ["sshPassword", "sshPassphrase", "httpPassword"];

impl ConnectionConfig {
    pub fn secret_mut(&mut self, name: &str) -> Option<&mut Option<String>> {
        match name {
            "sshPassword" => Some(&mut self.ssh_password),
            "sshPassphrase" => Some(&mut self.ssh_passphrase),
            "httpPassword" => Some(&mut self.http_password),
            _ => None,
        }
    }
    /// The profile without any password, as the UI sees it.
    pub fn without_secrets(self) -> ConnectionConfig {
        ConnectionConfig { password: None, ssh_password: None, ssh_passphrase: None, http_password: None, ..self }
    }
}

impl ConnectionConfig {
    pub fn driver(&self) -> DbResult<Driver> {
        self.driver.ok_or_else(|| "Connection has no driver".to_string())
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub sql: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    /// Set for statements that do not return rows.
    pub rows_affected: Option<u64>,
    /// True when more rows were available than `max_rows`.
    pub truncated: bool,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

impl QueryResult {
    pub fn with_columns(columns: Vec<String>) -> Self {
        QueryResult { columns, ..Default::default() }
    }
    pub fn affected(n: Option<u64>) -> Self {
        QueryResult { rows_affected: n, ..Default::default() }
    }
    /// Adds a row unless the limit was reached.
    pub fn push_row(&mut self, row: Vec<Option<String>>, max_rows: usize) -> bool {
        if self.rows.len() >= max_rows {
            self.truncated = true;
            false
        } else {
            self.rows.push(row);
            true
        }
    }
}

enum Kind {
    Mysql(mysql::MysqlSession),
    Postgres(postgres::PgSession),
    Sqlite(sqlite::SqliteSession),
    Mssql(mssql::MssqlSession),
    Oracle(oracle::OracleSession),
    /// MySQL / MariaDB / PostgreSQL through an HTTP tunnel script.
    Http(http::HttpSession, Driver),
}

pub struct Session {
    kind: Kind,
    /// Kept open while the session lives; closed when it is dropped.
    _ssh: Option<ssh::SshTunnel>,
}

/// The usual port of each server, when the profile leaves it at 0.
fn default_port(d: Driver) -> u16 {
    match d {
        Driver::Mysql | Driver::Mariadb => 3306,
        Driver::Postgres => 5432,
        Driver::Mssql => 1433,
        Driver::Oracle => 1521,
        Driver::Sqlite => 0,
    }
}

impl Session {
    /// Opens a new session. `database` overrides the profile's default database
    /// (for Oracle it selects the current schema).
    pub async fn connect(cfg: &ConnectionConfig, database: Option<&str>) -> DbResult<Session> {
        let db = database.filter(|d| !d.is_empty());
        let driver = cfg.driver()?;
        if driver != Driver::Sqlite && cfg.http_enabled {
            if cfg.ssh_enabled {
                return Err("Use either the SSH tunnel or the HTTP tunnel, not both".into());
            }
            if !matches!(driver, Driver::Mysql | Driver::Mariadb | Driver::Postgres) {
                return Err("The HTTP tunnel works with MySQL, MariaDB and PostgreSQL only".into());
            }
            let s = http::HttpSession::connect(cfg, db, default_port(driver)).await?;
            return Ok(Session { kind: Kind::Http(s, driver), _ssh: None });
        }

        // With an SSH tunnel the driver connects to a local port instead.
        let mut tunnel = None;
        let routed;
        let cfg = if driver != Driver::Sqlite && cfg.ssh_enabled {
            let host = if cfg.host.trim().is_empty() { "127.0.0.1" } else { cfg.host.trim() };
            let port = if cfg.port == 0 { default_port(driver) } else { cfg.port };
            let t = ssh::SshTunnel::open(cfg, host, port).await?;
            routed = ConnectionConfig { host: "127.0.0.1".into(), port: t.local_port, ..cfg.clone() };
            tunnel = Some(t);
            &routed
        } else {
            cfg
        };

        let open = async {
            Ok::<_, String>(match driver {
                Driver::Mysql | Driver::Mariadb => Kind::Mysql(mysql::MysqlSession::connect(cfg, db).await?),
                Driver::Postgres => Kind::Postgres(postgres::PgSession::connect(cfg, db).await?),
                Driver::Sqlite => Kind::Sqlite(sqlite::SqliteSession::connect(cfg).await?),
                Driver::Mssql => Kind::Mssql(mssql::MssqlSession::connect(cfg, db).await?),
                Driver::Oracle => Kind::Oracle(oracle::OracleSession::connect(cfg, db).await?),
            })
        };
        // A server that drops packets (or accepts but never answers) would
        // otherwise leave the connection "Connecting..." forever.
        let kind = match tokio::time::timeout(CONNECT_TIMEOUT, open).await {
            Ok(kind) => kind?,
            Err(_) => {
                let target = if tunnel.is_some() {
                    "the server through the SSH tunnel".to_string()
                } else {
                    let host = if cfg.host.trim().is_empty() { "localhost" } else { cfg.host.trim() };
                    let port = if cfg.port == 0 { default_port(driver) } else { cfg.port };
                    format!("{host}:{port}")
                };
                return Err(format!(
                    "Connection timed out: no answer from {target} after {} seconds. \
                     The server may be down, or a firewall is blocking the port.",
                    CONNECT_TIMEOUT.as_secs()
                ));
            }
        };
        Ok(Session { kind, _ssh: tunnel })
    }

    /// True if the underlying connection is known to be dead.
    pub fn is_closed(&self) -> bool {
        match &self.kind {
            Kind::Postgres(s) => s.is_closed(),
            _ => false,
        }
    }

    pub async fn server_version(&self) -> DbResult<String> {
        match &self.kind {
            Kind::Oracle(s) => s.server_version().await,
            _ => {
                let sql = match &self.kind {
                    Kind::Mysql(_) | Kind::Http(_, Driver::Mysql | Driver::Mariadb) => "SELECT VERSION()",
                    Kind::Postgres(_) | Kind::Http(..) => "SELECT version()",
                    Kind::Sqlite(_) => "SELECT 'SQLite ' || sqlite_version()",
                    Kind::Mssql(_) => "SELECT @@VERSION",
                    Kind::Oracle(_) => unreachable!(),
                };
                let r = self.run(sql, 1).await?.remove(0);
                Ok(r
                    .rows
                    .first()
                    .and_then(|row| row.first().cloned().flatten())
                    .unwrap_or_default())
            }
        }
    }

    /// Runs exactly one statement.
    async fn run(&self, sql: &str, max_rows: usize) -> DbResult<Vec<QueryResult>> {
        match &self.kind {
            Kind::Mysql(s) => s.execute(sql, max_rows).await,
            Kind::Postgres(s) => s.execute(sql, max_rows).await,
            Kind::Sqlite(s) => s.execute(sql, max_rows).await,
            Kind::Mssql(s) => s.execute(sql, max_rows).await,
            Kind::Oracle(s) => s.execute(sql, max_rows).await,
            Kind::Http(s, _) => s.execute(sql, max_rows).await,
        }
        .map(|mut v| {
            if v.is_empty() {
                v.push(QueryResult::affected(None));
            }
            v
        })
    }

    /// Runs each statement in turn. Execution stops at the first error, which is
    /// reported as a result carrying `error`.
    pub async fn execute_all(&self, statements: Vec<String>, max_rows: usize) -> Vec<QueryResult> {
        let mut out = Vec::new();
        for sql in statements {
            let started = Instant::now();
            match self.run(&sql, max_rows).await {
                Ok(results) => {
                    let elapsed = started.elapsed().as_millis() as u64;
                    for mut r in results {
                        r.sql = sql.clone();
                        r.elapsed_ms = elapsed;
                        out.push(r);
                    }
                }
                Err(e) => {
                    out.push(QueryResult {
                        sql,
                        error: Some(e),
                        elapsed_ms: started.elapsed().as_millis() as u64,
                        ..Default::default()
                    });
                    break;
                }
            }
        }
        out
    }
}

// ---------- value formatting helpers shared by drivers ----------

pub fn bytes_to_display(b: &[u8]) -> String {
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => hex(b),
    }
}

/// Full hex of binary values (dumps rely on it being complete); the grid
/// shortens long values for display.
pub fn hex(b: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
    let mut s = String::with_capacity(2 + b.len() * 2);
    s.push_str("0x");
    for byte in b {
        s.push(DIGITS[(byte >> 4) as usize] as char);
        s.push(DIGITS[(byte & 15) as usize] as char);
    }
    s
}

pub fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs the network: 10.255.255.1 is unroutable, so packets are dropped.
    #[tokio::test]
    #[ignore]
    async fn unanswered_connect_times_out() {
        let cfg = ConnectionConfig { driver: Some(Driver::Mysql), host: "10.255.255.1".into(), port: 3306, user: "x".into(), ..Default::default() };
        let start = Instant::now();
        let e = Session::connect(&cfg, None).await.err().expect("must fail");
        assert!(e.contains("timed out"), "{e}");
        assert!(start.elapsed() < CONNECT_TIMEOUT + Duration::from_secs(3));
    }

    #[tokio::test]
    async fn sqlite_round_trip() {
        let path = std::env::temp_dir().join(format!("everysql-test-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let cfg = ConnectionConfig {
            driver: Some(Driver::Sqlite),
            file: path.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let s = Session::connect(&cfg, None).await.unwrap();
        let stmts = crate::split::split_statements(
            "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, b BLOB);
             INSERT INTO t(name, b) VALUES ('a', x'00ff'), (NULL, NULL);
             SELECT * FROM \"main\".\"t\" LIMIT 200 OFFSET 0;
             UPDATE \"main\".\"t\" SET \"name\" = 'it''s' WHERE \"id\" = '2';
             INSERT INTO \"main\".\"t\" DEFAULT VALUES;
             DELETE FROM \"main\".\"t\" WHERE \"id\" = '1';
             SELECT name AS \"Name\", CASE WHEN pk > 0 THEN 'PRI' ELSE '' END AS \"Key\" FROM pragma_table_info('t', 'main') ORDER BY cid;
             SELECT COUNT(*) FROM \"main\".\"t\"",
            Driver::Sqlite,
        );
        let r = s.execute_all(stmts, 100).await;
        assert!(r.iter().all(|x| x.error.is_none()), "{:?}", r);
        assert_eq!(r[1].rows_affected, Some(2));
        assert_eq!(r[2].rows[0], vec![Some("1".into()), Some("a".into()), Some("0x00FF".into())]);
        assert_eq!(r[2].rows[1][1], None);
        assert_eq!(r[3].rows_affected, Some(1));
        assert_eq!(r[6].rows[0], vec![Some("id".into()), Some("PRI".into())]);
        assert_eq!(r[7].rows[0][0].as_deref(), Some("2"));
        // An error stops the batch and is reported on the failing statement.
        let r = s.execute_all(vec!["SELECT nope".into(), "SELECT 1".into()], 10).await;
        assert_eq!(r.len(), 1);
        assert!(r[0].error.is_some());
        drop(s);
        let _ = std::fs::remove_file(&path);
    }
}
