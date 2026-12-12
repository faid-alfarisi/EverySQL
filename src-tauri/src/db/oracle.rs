//! Oracle support through ODPI-C. Needs Oracle Instant Client (or a full
//! client) on the machine at runtime; it is loaded dynamically on first use.

use super::{err, ConnectionConfig, DbResult, QueryResult};
use oracle::Connection;
use std::sync::{Arc, Mutex};

pub struct OracleSession {
    conn: Arc<Mutex<Connection>>,
}

impl OracleSession {
    pub async fn connect(cfg: &ConnectionConfig, schema: Option<&str>) -> DbResult<Self> {
        let host = if cfg.host.is_empty() { "localhost".to_string() } else { cfg.host.clone() };
        let port = if cfg.port == 0 { 1521 } else { cfg.port };
        let service = if cfg.database.is_empty() { "XE".to_string() } else { cfg.database.clone() };
        let connect_string = format!("//{host}:{port}/{service}");
        let user = cfg.user.clone();
        let password = cfg.password.clone().unwrap_or_default();
        let schema = schema.map(str::to_string);

        let conn = tokio::task::spawn_blocking(move || -> Result<Connection, String> {
            let mut conn = Connection::connect(user, password, connect_string).map_err(oracle_err)?;
            conn.set_autocommit(true);
            if let Some(schema) = schema {
                let sql = format!("ALTER SESSION SET CURRENT_SCHEMA = \"{}\"", schema.replace('"', ""));
                conn.execute(&sql, &[]).map_err(oracle_err)?;
            }
            Ok(conn)
        })
        .await
        .map_err(err)??;
        Ok(OracleSession { conn: Arc::new(Mutex::new(conn)) })
    }

    pub async fn server_version(&self) -> DbResult<String> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().map_err(err)?;
            let (_, banner) = conn.server_version().map_err(oracle_err)?;
            Ok(banner)
        })
        .await
        .map_err(err)?
    }

    pub async fn execute(&self, sql: &str, max_rows: usize) -> DbResult<Vec<QueryResult>> {
        let conn = self.conn.clone();
        let sql = sql.to_string();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().map_err(err)?;
            run(&conn, &sql, max_rows).map(|r| vec![r]).map_err(oracle_err)
        })
        .await
        .map_err(err)?
    }
}

fn run(conn: &Connection, sql: &str, max_rows: usize) -> oracle::Result<QueryResult> {
    let mut stmt = conn.statement(sql).build()?;
    if !stmt.is_query() {
        stmt.execute(&[])?;
        let n = stmt.row_count()?;
        return Ok(QueryResult::affected(Some(n)));
    }
    let rows = stmt.query(&[])?;
    let names = rows.column_info().iter().map(|c| c.name().to_string()).collect();
    let mut result = QueryResult::with_columns(names);
    for row in rows {
        let row = row?;
        let mut vals = Vec::new();
        for v in row.sql_values() {
            vals.push(if v.is_null()? { None } else { Some(v.get::<String>()?) });
        }
        if !result.push_row(vals, max_rows) {
            break;
        }
    }
    Ok(result)
}

fn oracle_err(e: oracle::Error) -> String {
    let s = e.to_string();
    if s.contains("DPI-1047") {
        format!("{s}\n\nOracle Instant Client was not found. Install it and make sure it is on PATH (Windows), DYLD_LIBRARY_PATH (macOS) or LD_LIBRARY_PATH (Linux).")
    } else {
        s
    }
}
