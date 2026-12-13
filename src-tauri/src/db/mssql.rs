use super::{err, hex, ConnectionConfig, DbResult, QueryResult};
use futures_util::TryStreamExt;
use tiberius::{AuthMethod, Client, ColumnData, Config, EncryptionLevel, FromSql, QueryItem};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

type MsClient = Client<Compat<TcpStream>>;

pub struct MssqlSession {
    client: Mutex<MsClient>,
}

impl MssqlSession {
    pub async fn connect(cfg: &ConnectionConfig, db: Option<&str>) -> DbResult<Self> {
        let mut config = Config::new();
        config.host(if cfg.host.is_empty() { "localhost" } else { &cfg.host });
        config.port(if cfg.port == 0 { 1433 } else { cfg.port });
        config.application_name("EverySQL");
        if let Some(db) = db.or((!cfg.database.is_empty()).then_some(cfg.database.as_str())) {
            config.database(db);
        }
        config.authentication(auth(cfg));
        config.encryption(if cfg.ssl { EncryptionLevel::Required } else { EncryptionLevel::Off });
        // Local and dev servers almost always use self-signed certificates.
        config.trust_cert();

        let client = match connect_once(config.clone()).await {
            // Azure SQL may redirect us to another node.
            Err(tiberius::error::Error::Routing { host, port }) => {
                config.host(&host);
                config.port(port);
                connect_once(config).await.map_err(err)?
            }
            other => other.map_err(err)?,
        };
        Ok(MssqlSession { client: Mutex::new(client) })
    }

    pub async fn execute(&self, sql: &str, max_rows: usize) -> DbResult<Vec<QueryResult>> {
        let mut client = self.client.lock().await;

        // DML goes through `execute` so we get an affected-rows count back.
        if is_dml(sql) {
            let r = client.execute(sql, &[]).await.map_err(err)?;
            return Ok(vec![QueryResult::affected(Some(r.total()))]);
        }

        let mut stream = client.simple_query(sql).await.map_err(err)?;
        let mut out = Vec::new();
        let mut current: Option<QueryResult> = None;
        while let Some(item) = stream.try_next().await.map_err(err)? {
            match item {
                QueryItem::Metadata(meta) => {
                    if let Some(r) = current.take() {
                        out.push(r);
                    }
                    current = Some(QueryResult::with_columns(
                        meta.columns().iter().map(|c| c.name().to_string()).collect(),
                    ));
                }
                QueryItem::Row(row) => {
                    if let Some(r) = current.as_mut() {
                        if r.rows.len() < max_rows {
                            let vals = row.into_iter().map(|d| value_to_string(&d)).collect();
                            r.push_row(vals, max_rows);
                        } else {
                            r.truncated = true;
                        }
                    }
                }
            }
        }
        if let Some(r) = current {
            out.push(r);
        }
        Ok(out)
    }
}

async fn connect_once(config: Config) -> tiberius::Result<MsClient> {
    let tcp = TcpStream::connect(config.get_addr()).await?;
    tcp.set_nodelay(true)?;
    Client::connect(config, tcp.compat_write()).await
}

fn auth(cfg: &ConnectionConfig) -> AuthMethod {
    // An empty user name means Windows integrated authentication.
    #[cfg(windows)]
    if cfg.user.is_empty() {
        return AuthMethod::Integrated;
    }
    // DOMAIN\user logs in as that Windows account (NTLM).
    #[cfg(windows)]
    if cfg.user.contains('\\') {
        return AuthMethod::windows(&cfg.user, cfg.password.clone().unwrap_or_default());
    }
    AuthMethod::sql_server(&cfg.user, cfg.password.clone().unwrap_or_default())
}

fn is_dml(sql: &str) -> bool {
    let first = sql
        .trim_start()
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    matches!(first.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE")
        && !sql.to_ascii_uppercase().contains("OUTPUT")
}

fn value_to_string(d: &ColumnData<'static>) -> Option<String> {
    use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime};
    match d {
        ColumnData::U8(v) => v.map(|x| x.to_string()),
        ColumnData::I16(v) => v.map(|x| x.to_string()),
        ColumnData::I32(v) => v.map(|x| x.to_string()),
        ColumnData::I64(v) => v.map(|x| x.to_string()),
        ColumnData::F32(v) => v.map(|x| x.to_string()),
        ColumnData::F64(v) => v.map(|x| x.to_string()),
        ColumnData::Bit(v) => v.map(|x| if x { "1".into() } else { "0".into() }),
        ColumnData::String(v) => v.as_ref().map(|s| s.to_string()),
        ColumnData::Guid(v) => v.map(|g| g.to_string().to_uppercase()),
        ColumnData::Binary(v) => v.as_ref().map(|b| hex(b)),
        ColumnData::Numeric(v) => v.map(|n| n.to_string()),
        ColumnData::Xml(v) => v.as_ref().map(|x| x.to_string()),
        ColumnData::DateTime(_) | ColumnData::SmallDateTime(_) | ColumnData::DateTime2(_) => {
            NaiveDateTime::from_sql(d).ok().flatten().map(|x| x.to_string())
        }
        ColumnData::Date(_) => NaiveDate::from_sql(d).ok().flatten().map(|x| x.to_string()),
        ColumnData::Time(_) => NaiveTime::from_sql(d).ok().flatten().map(|x| x.to_string()),
        ColumnData::DateTimeOffset(_) => DateTime::<FixedOffset>::from_sql(d)
            .ok()
            .flatten()
            .map(|x| x.to_string()),
    }
}
