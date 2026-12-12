use super::{bytes_to_display, err, ConnectionConfig, DbResult, QueryResult};
use mysql_async::prelude::*;
use mysql_async::{Conn, OptsBuilder, Row, SslOpts, Value};
use tokio::sync::Mutex;

pub struct MysqlSession {
    conn: Mutex<Conn>,
}

impl MysqlSession {
    pub async fn connect(cfg: &ConnectionConfig, db: Option<&str>) -> DbResult<Self> {
        let db = db
            .map(str::to_string)
            .or_else(|| (!cfg.database.is_empty()).then(|| cfg.database.clone()));
        let mut opts = OptsBuilder::default()
            .ip_or_hostname(if cfg.host.is_empty() { "localhost".to_string() } else { cfg.host.clone() })
            .tcp_port(if cfg.port == 0 { 3306 } else { cfg.port })
            .user(Some(cfg.user.clone()))
            .pass(cfg.password.clone())
            .db_name(db)
            .prefer_socket(false);
        if cfg.ssl {
            opts = opts.ssl_opts(Some(
                SslOpts::default()
                    .with_danger_accept_invalid_certs(true)
                    .with_danger_skip_domain_validation(true),
            ));
        }
        let conn = Conn::new(opts).await.map_err(err)?;
        Ok(MysqlSession { conn: Mutex::new(conn) })
    }

    pub async fn execute(&self, sql: &str, max_rows: usize) -> DbResult<Vec<QueryResult>> {
        let mut conn = self.conn.lock().await;
        let mut result = conn.query_iter(sql).await.map_err(err)?;
        let mut out = Vec::new();
        // Each iteration consumes one result set.
        while !result.is_empty() {
            let columns: Vec<String> = result
                .columns()
                .map(|cols| cols.iter().map(|c| c.name_str().into_owned()).collect())
                .unwrap_or_default();
            let rows: Vec<Row> = result.collect().await.map_err(err)?;
            if columns.is_empty() {
                out.push(QueryResult::affected(Some(result.affected_rows())));
            } else {
                let mut r = QueryResult::with_columns(columns);
                for row in rows {
                    let vals = row.unwrap().iter().map(value_to_string).collect();
                    if !r.push_row(vals, max_rows) {
                        break;
                    }
                }
                out.push(r);
            }
        }
        if out.is_empty() {
            out.push(QueryResult::affected(Some(result.affected_rows())));
        }
        drop(result);
        Ok(out)
    }
}

fn value_to_string(v: &Value) -> Option<String> {
    Some(match v {
        Value::NULL => return None,
        Value::Bytes(b) => bytes_to_display(b),
        Value::Int(i) => i.to_string(),
        Value::UInt(u) => u.to_string(),
        Value::Float(f) => f.to_string(),
        Value::Double(d) => d.to_string(),
        Value::Date(y, m, d, h, mi, s, us) => {
            if *us > 0 {
                format!("{y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{s:02}.{us:06}")
            } else {
                format!("{y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{s:02}")
            }
        }
        Value::Time(neg, days, h, mi, s, us) => {
            let hours = *days as u64 * 24 + *h as u64;
            let sign = if *neg { "-" } else { "" };
            if *us > 0 {
                format!("{sign}{hours:02}:{mi:02}:{s:02}.{us:06}")
            } else {
                format!("{sign}{hours:02}:{mi:02}:{s:02}")
            }
        }
    })
}
