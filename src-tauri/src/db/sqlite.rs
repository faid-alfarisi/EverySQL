use super::{err, hex, ConnectionConfig, DbResult, QueryResult};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};
use std::sync::{Arc, Mutex};

pub struct SqliteSession {
    conn: Arc<Mutex<Connection>>,
}

impl SqliteSession {
    pub async fn connect(cfg: &ConnectionConfig) -> DbResult<Self> {
        if cfg.file.trim().is_empty() {
            return Err("Choose a SQLite database file".into());
        }
        let path = cfg.file.clone();
        let conn = tokio::task::spawn_blocking(move || {
            Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_URI,
            )
        })
        .await
        .map_err(err)?
        .map_err(err)?;
        Ok(SqliteSession { conn: Arc::new(Mutex::new(conn)) })
    }

    pub async fn execute(&self, sql: &str, max_rows: usize) -> DbResult<Vec<QueryResult>> {
        let conn = self.conn.clone();
        let sql = sql.to_string();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().map_err(err)?;
            run(&conn, &sql, max_rows).map(|r| vec![r]).map_err(err)
        })
        .await
        .map_err(err)?
    }
}

fn run(conn: &Connection, sql: &str, max_rows: usize) -> rusqlite::Result<QueryResult> {
    let mut stmt = conn.prepare(sql)?;
    let ncol = stmt.column_count();
    if ncol == 0 {
        let n = stmt.execute([])?;
        return Ok(QueryResult::affected(Some(n as u64)));
    }
    let names: Vec<String> = stmt.column_names().into_iter().map(String::from).collect();
    let mut result = QueryResult::with_columns(names);
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let mut vals = Vec::with_capacity(ncol);
        for i in 0..ncol {
            vals.push(match row.get_ref(i)? {
                ValueRef::Null => None,
                ValueRef::Integer(v) => Some(v.to_string()),
                ValueRef::Real(v) => Some(v.to_string()),
                ValueRef::Text(t) => Some(String::from_utf8_lossy(t).into_owned()),
                ValueRef::Blob(b) => Some(hex(b)),
            });
        }
        if !result.push_row(vals, max_rows) {
            break;
        }
    }
    Ok(result)
}
