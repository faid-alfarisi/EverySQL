use super::{err, ConnectionConfig, DbResult, QueryResult};
use std::time::Duration;
use tokio_postgres::config::SslMode;
use tokio_postgres::{Client, NoTls, SimpleQueryMessage};

pub struct PgSession {
    client: Client,
}

impl PgSession {
    pub async fn connect(cfg: &ConnectionConfig, db: Option<&str>) -> DbResult<Self> {
        let dbname = db
            .map(str::to_string)
            .or_else(|| (!cfg.database.is_empty()).then(|| cfg.database.clone()))
            .unwrap_or_else(|| "postgres".to_string());
        let mut pg = tokio_postgres::Config::new();
        pg.host(if cfg.host.is_empty() { "localhost" } else { &cfg.host })
            .port(if cfg.port == 0 { 5432 } else { cfg.port })
            .user(&cfg.user)
            .dbname(&dbname)
            .application_name("EverySQL")
            .connect_timeout(Duration::from_secs(15));
        if let Some(pw) = &cfg.password {
            pg.password(pw);
        }

        let client = if cfg.ssl {
            // Like libpq's sslmode=require: encrypt, but do not verify the certificate.
            let mut tls = native_tls::TlsConnector::builder();
            tls.danger_accept_invalid_certs(true).danger_accept_invalid_hostnames(true);
            if let Some(cert) = super::tls::client_cert(cfg)? {
                tls.identity(cert.identity()?);
            }
            let tls = tls.build().map_err(err)?;
            let tls = postgres_native_tls::MakeTlsConnector::new(tls);
            pg.ssl_mode(SslMode::Require);
            let (client, connection) = pg.connect(tls).await.map_err(err)?;
            tauri::async_runtime::spawn(async move {
                let _ = connection.await;
            });
            client
        } else {
            pg.ssl_mode(SslMode::Disable);
            let (client, connection) = pg.connect(NoTls).await.map_err(err)?;
            tauri::async_runtime::spawn(async move {
                let _ = connection.await;
            });
            client
        };
        Ok(PgSession { client })
    }

    pub fn is_closed(&self) -> bool {
        self.client.is_closed()
    }

    pub async fn execute(&self, sql: &str, max_rows: usize) -> DbResult<Vec<QueryResult>> {
        let messages = self.client.simple_query(sql).await.map_err(pg_err)?;
        let mut out = Vec::new();
        let mut current: Option<QueryResult> = None;
        for msg in messages {
            match msg {
                SimpleQueryMessage::RowDescription(cols) => {
                    current = Some(QueryResult::with_columns(
                        cols.iter().map(|c| c.name().to_string()).collect(),
                    ));
                }
                SimpleQueryMessage::Row(row) => {
                    let r = current.get_or_insert_with(|| {
                        QueryResult::with_columns(
                            row.columns().iter().map(|c| c.name().to_string()).collect(),
                        )
                    });
                    let vals = (0..row.len()).map(|i| row.get(i).map(str::to_string)).collect();
                    r.push_row(vals, max_rows);
                }
                SimpleQueryMessage::CommandComplete(n) => match current.take() {
                    Some(r) => out.push(r),
                    None => out.push(QueryResult::affected(Some(n))),
                },
                _ => {}
            }
        }
        if let Some(r) = current {
            out.push(r);
        }
        Ok(out)
    }
}

/// Includes the server's detail/hint in the message instead of just "db error".
fn pg_err(e: tokio_postgres::Error) -> String {
    if let Some(db) = e.as_db_error() {
        let mut s = format!("{}: {}", db.severity(), db.message());
        if let Some(d) = db.detail() {
            s.push_str(&format!("\nDETAIL: {d}"));
        }
        if let Some(h) = db.hint() {
            s.push_str(&format!("\nHINT: {h}"));
        }
        if let Some(tokio_postgres::error::ErrorPosition::Original(p)) = db.position() {
            s.push_str(&format!("\nPOSITION: {p}"));
        }
        s
    } else {
        e.to_string()
    }
}
