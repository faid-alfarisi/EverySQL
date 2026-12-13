//! HTTP tunnel, compatible with Navicat's `ntunnel_mysql.php` and
//! `ntunnel_pgsql.php` scripts placed on the web server.
//!
//! Each request is a form POST (`actn`, `host`, `port`, `login`, `password`,
//! `db`, `q[]`) and the script opens a fresh database connection for it, so
//! session state (variables, temporary tables, an open transaction) only
//! lasts within one request. Statements run together in one call share it.
//!
//! Response format (big-endian):
//!   header:  u32 1111, u16 script version, u32 errno, 6 bytes zero
//!            errno > 0 → block(message)
//!   per statement: u32 errno, u32 affected, u32 insert id, u32 fields, u32 rows, 12 bytes zero
//!            errno > 0 → block(message)
//!            fields > 0 → fields × (block name, block table, u32 type, u32 flags, u32 length)
//!                         rows × fields × (0xFF = NULL | block value)
//!            otherwise  → block(info)
//!            then 0x01 (more follow) or 0x00 (last)
//!   block:   u8 len < 254, or 0xFE + u32 len, then the bytes

use super::{bytes_to_display, ConnectionConfig, DbResult, QueryResult};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use std::time::Duration;

pub struct HttpSession {
    client: reqwest::Client,
    url: String,
    base64: bool,
    auth: Option<(String, String)>,
    host: String,
    port: u16,
    login: String,
    password: String,
    db: String,
}

impl HttpSession {
    pub async fn connect(cfg: &ConnectionConfig, database: Option<&str>, default_port: u16) -> DbResult<HttpSession> {
        let url = cfg.http_url.trim().to_string();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("HTTP tunnel: enter the full tunnel URL, e.g. https://example.com/ntunnel_mysql.php".into());
        }
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(600))
            .user_agent(concat!("EverySQL/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| e.to_string())?;
        let s = HttpSession {
            client,
            url,
            base64: cfg.http_base64,
            auth: (!cfg.http_user.is_empty()).then(|| (cfg.http_user.clone(), cfg.http_password.clone().unwrap_or_default())),
            host: if cfg.host.trim().is_empty() { "localhost".into() } else { cfg.host.trim().to_string() },
            port: if cfg.port == 0 { default_port } else { cfg.port },
            login: cfg.user.clone(),
            password: cfg.password.clone().unwrap_or_default(),
            db: database.map(str::to_string).unwrap_or_else(|| cfg.database.clone()),
        };
        // "C" = connect only: proves the URL, the script and the login work.
        let body = s.post("C", &[]).await?;
        Reader::new(&body).header()?;
        Ok(s)
    }

    async fn post(&self, action: &str, queries: &[&str]) -> DbResult<Vec<u8>> {
        let port = self.port.to_string();
        let mut form: Vec<(&str, String)> = vec![
            ("actn", action.into()),
            ("host", self.host.clone()),
            ("port", port),
            ("login", self.login.clone()),
            ("password", self.password.clone()),
            ("db", self.db.clone()),
        ];
        if self.base64 {
            form.push(("encodeBase64", "1".into()));
        }
        for q in queries {
            form.push(("q[]", if self.base64 { B64.encode(q) } else { q.to_string() }));
        }
        let mut req = self.client.post(&self.url).form(&form);
        if let Some((u, p)) = &self.auth {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req.send().await.map_err(|e| format!("HTTP tunnel: {}", without_url(e)))?;
        let status = resp.status();
        let body = resp.bytes().await.map_err(|e| format!("HTTP tunnel: {}", without_url(e)))?.to_vec();
        if !status.is_success() {
            return Err(format!("HTTP tunnel: the server answered {status}"));
        }
        Ok(body)
    }

    pub async fn execute(&self, sql: &str, max_rows: usize) -> DbResult<Vec<QueryResult>> {
        let body = self.post("Q", &[sql]).await?;
        parse_results(&body, max_rows)
    }
}

/// Parses a reply to a "Q" request. A statement error becomes `Err`.
pub fn parse_results(body: &[u8], max_rows: usize) -> DbResult<Vec<QueryResult>> {
    let mut r = Reader::new(body);
    r.header()?;
    let mut out = Vec::new();
    while !r.done() {
        let errno = r.u32()?;
        let affected = r.u32()?;
        let _insert_id = r.u32()?;
        let fields = r.u32()? as usize;
        let rows = r.u32()? as usize;
        r.skip(12)?;
        if errno > 0 {
            return Err(String::from_utf8_lossy(r.block()?).into_owned());
        }
        if fields > 0 {
            let mut columns = Vec::with_capacity(fields);
            for _ in 0..fields {
                columns.push(String::from_utf8_lossy(r.block()?).into_owned());
                r.block()?; // table
                r.skip(12)?; // type, flags, length
            }
            let mut res = QueryResult::with_columns(columns);
            for _ in 0..rows {
                let mut row = Vec::with_capacity(fields);
                for _ in 0..fields {
                    row.push(r.value()?.map(bytes_to_display));
                }
                res.push_row(row, max_rows);
            }
            out.push(res);
        } else {
            r.block()?; // info text
            out.push(QueryResult::affected(Some(affected as u64)));
        }
        // 0x01 = another result follows, 0x00 = last.
        match r.u8() {
            Ok(1) => continue,
            _ => break,
        }
    }
    Ok(out)
}

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn new(b: &'a [u8]) -> Self {
        Reader { b, at: 0 }
    }
    fn done(&self) -> bool {
        self.at >= self.b.len()
    }
    fn take(&mut self, n: usize) -> DbResult<&'a [u8]> {
        if self.at + n > self.b.len() {
            return Err("HTTP tunnel: the reply was cut short".into());
        }
        let s = &self.b[self.at..self.at + n];
        self.at += n;
        Ok(s)
    }
    fn skip(&mut self, n: usize) -> DbResult<()> {
        self.take(n).map(|_| ())
    }
    fn u8(&mut self) -> DbResult<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> DbResult<u16> {
        let s = self.take(2)?;
        Ok(u16::from_be_bytes([s[0], s[1]]))
    }
    fn u32(&mut self) -> DbResult<u32> {
        let s = self.take(4)?;
        Ok(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn block(&mut self) -> DbResult<&'a [u8]> {
        let n = match self.u8()? {
            0xFE => self.u32()? as usize,
            n => n as usize,
        };
        self.take(n)
    }
    /// A row value: 0xFF is NULL, anything else a block.
    fn value(&mut self) -> DbResult<Option<&'a [u8]>> {
        if self.b.get(self.at) == Some(&0xFF) {
            self.at += 1;
            return Ok(None);
        }
        self.block().map(Some)
    }
    /// Checks the reply header; a connection error becomes `Err`.
    fn header(&mut self) -> DbResult<()> {
        let magic = self.u32().map_err(|_| not_tunnel(self.b))?;
        if magic != 1111 {
            return Err(not_tunnel(self.b));
        }
        let _version = self.u16()?;
        let errno = self.u32()?;
        self.skip(6)?;
        if errno > 0 {
            let msg = self.block().map(|m| String::from_utf8_lossy(m).into_owned()).unwrap_or_default();
            return Err(match errno {
                202 if msg.is_empty() => "HTTP tunnel: the script could not connect to the database".into(),
                _ => msg,
            });
        }
        Ok(())
    }
}

fn not_tunnel(body: &[u8]) -> String {
    let text = String::from_utf8_lossy(&body[..body.len().min(200)]).trim().to_string();
    if text.is_empty() {
        "HTTP tunnel: the URL returned an empty reply. Check that it points to ntunnel_mysql.php or ntunnel_pgsql.php".into()
    } else {
        format!("HTTP tunnel: the URL did not answer like a tunnel script. It returned: {text}")
    }
}

fn without_url(e: reqwest::Error) -> String {
    e.without_url().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(v: &[u8]) -> Vec<u8> {
        let mut o = Vec::new();
        if v.len() < 254 {
            o.push(v.len() as u8);
        } else {
            o.push(0xFE);
            o.extend((v.len() as u32).to_be_bytes());
        }
        o.extend(v);
        o
    }
    fn header(errno: u32) -> Vec<u8> {
        let mut o = 1111u32.to_be_bytes().to_vec();
        o.extend(206u16.to_be_bytes());
        o.extend(errno.to_be_bytes());
        o.extend([0; 6]);
        o
    }
    fn rs_header(errno: u32, affected: u32, fields: u32, rows: u32) -> Vec<u8> {
        let mut o = Vec::new();
        for v in [errno, affected, 0, fields, rows] {
            o.extend(v.to_be_bytes());
        }
        o.extend([0; 12]);
        o
    }

    #[test]
    fn parses_rows_nulls_and_long_values() {
        let long = vec![b'x'; 300];
        let mut b = header(0);
        b.extend(rs_header(0, 2, 2, 2));
        for name in ["id", "name"] {
            b.extend(block(name.as_bytes()));
            b.extend(block(b"t"));
            b.extend([0; 12]);
        }
        b.extend(block(b"1"));
        b.extend(block(&long));
        b.extend(block(b"2"));
        b.push(0xFF);
        b.push(0);
        let r = parse_results(&b, 100).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].columns, ["id", "name"]);
        assert_eq!(r[0].rows[0], [Some("1".into()), Some("x".repeat(300))]);
        assert_eq!(r[0].rows[1], [Some("2".into()), None]);
    }

    #[test]
    fn parses_affected_rows_and_errors() {
        let mut b = header(0);
        b.extend(rs_header(0, 3, 0, 0));
        b.extend(block(b"Rows matched: 3"));
        b.push(0);
        assert_eq!(parse_results(&b, 10).unwrap()[0].rows_affected, Some(3));

        let mut b = header(0);
        b.extend(rs_header(1064, 0, 0, 0));
        b.extend(block(b"You have an error in your SQL syntax"));
        b.push(0);
        assert!(parse_results(&b, 10).unwrap_err().contains("SQL syntax"));

        let mut b = header(1045);
        b.extend(block(b"Access denied for user 'root'"));
        assert!(parse_results(&b, 10).unwrap_err().contains("Access denied"));
    }

    #[test]
    fn truncates_at_max_rows() {
        let mut b = header(0);
        b.extend(rs_header(0, 5, 1, 5));
        b.extend(block(b"n"));
        b.extend(block(b""));
        b.extend([0; 12]);
        for i in 0..5 {
            b.extend(block(i.to_string().as_bytes()));
        }
        b.push(0);
        let r = parse_results(&b, 3).unwrap();
        assert_eq!(r[0].rows.len(), 3);
        assert!(r[0].truncated);
    }

    /// Against a live tunnel: set EVERYSQL_TEST_TUNNEL to the folder URL serving
    /// ntunnel_mysql.php and echo.php, then `cargo test -- --ignored live_tunnel`.
    #[tokio::test]
    #[ignore]
    async fn live_tunnel() {
        let Ok(base) = std::env::var("EVERYSQL_TEST_TUNNEL") else { return };
        let mut cfg = ConnectionConfig {
            host: "127.0.0.1".into(),
            port: 3306,
            user: "everysql_no_such_user".into(),
            password: Some("wrong".into()),
            http_enabled: true,
            http_url: format!("{base}/ntunnel_mysql.php"),
            ..Default::default()
        };
        // The real Navicat script reaches MySQL and passes its error back.
        let err = HttpSession::connect(&cfg, None, 3306).await.err().expect("login must fail");
        assert!(err.contains("Access denied"), "{err}");

        // The echo fixture proves queries, database and login arrive intact.
        for b64 in [false, true] {
            cfg.http_url = format!("{base}/echo.php");
            cfg.http_base64 = b64;
            let s = HttpSession::connect(&cfg, Some("shop"), 3306).await.unwrap();
            let sql = "SELECT 'a&b=c', \"q[]\" -- ünïcode ✓\nFROM t";
            let r = s.execute(sql, 10).await.unwrap();
            assert_eq!(r[0].rows[0][0].as_deref(), Some(sql), "base64={b64}");
            assert_eq!(r[0].rows[0][1].as_deref(), Some("shop"));
            assert_eq!(r[0].rows[0][2].as_deref(), Some("everysql_no_such_user"));
            assert_eq!(r[0].rows[0][3].as_deref(), Some("127.0.0.1:3306"));
        }

        cfg.http_url = format!("{base}/missing.php");
        let err = HttpSession::connect(&cfg, None, 3306).await.err().unwrap();
        assert!(err.contains("404") || err.contains("did not answer"), "{err}");
    }

    #[test]
    fn rejects_non_tunnel_replies() {
        assert!(parse_results(b"<html>404 Not Found</html>", 10).unwrap_err().contains("did not answer like a tunnel"));
        assert!(parse_results(b"", 10).unwrap_err().contains("empty reply"));
    }
}
