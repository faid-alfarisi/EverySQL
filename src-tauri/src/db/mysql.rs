use super::{bytes_to_display, err, ConnectionConfig, DbResult, QueryResult};
use mysql_async::prelude::*;
use mysql_async::{ClientIdentity, Conn, OptsBuilder, Row, SslOpts, Value};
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
            .prefer_socket(false)
            // Accounts with pre-4.1 password hashes (servers before 5.7).
            .secure_auth(false)
            // mysql_clear_password (LDAP / PAM accounts) sends the password
            // as is, so only allow it when the link itself is encrypted.
            .enable_cleartext_plugin(cfg.ssl || cfg.ssh_enabled);
        if cfg.ssl {
            let identity = super::tls::client_cert(cfg)?.map(|c| {
                // Check here so a bad file gives a clear message.
                c.identity().map(|_| ClientIdentity::from_pem(c.cert, c.key))
            });
            opts = opts.ssl_opts(Some(
                SslOpts::default()
                    .with_danger_accept_invalid_certs(true)
                    .with_danger_skip_domain_validation(true)
                    .with_client_identity(identity.transpose()?),
            ));
        }
        let conn = Conn::new(opts).await.map_err(|e| match e {
            mysql_async::Error::Driver(mysql_async::DriverError::CleartextPluginDisabled) => {
                "This account logs in with a plain-text password (mysql_clear_password, \
                 used for LDAP and PAM accounts). Turn on SSL or an SSH tunnel for this \
                 connection so the password is not sent unencrypted."
                    .to_string()
            }
            e => err(e),
        })?;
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A pretend MariaDB that logs the user in through PAM's "dialog":
    /// asks for the password, then a second question, and answers with an
    /// error whose text says whether both answers were the password.
    async fn fake_pam_server() -> (u16, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut seq = 0u8;
            async fn send(sock: &mut tokio::net::TcpStream, seq: &mut u8, body: &[u8]) {
                let len = body.len() as u32;
                let mut p = vec![len as u8, (len >> 8) as u8, (len >> 16) as u8, *seq];
                p.extend_from_slice(body);
                sock.write_all(&p).await.unwrap();
                *seq = seq.wrapping_add(1);
            }
            async fn recv(sock: &mut tokio::net::TcpStream, seq: &mut u8) -> Vec<u8> {
                let mut head = [0u8; 4];
                sock.read_exact(&mut head).await.unwrap();
                let len = head[0] as usize | (head[1] as usize) << 8 | (head[2] as usize) << 16;
                let mut body = vec![0u8; len];
                sock.read_exact(&mut body).await.unwrap();
                *seq = head[3].wrapping_add(1);
                body
            }
            // Greeting (protocol 10).
            let mut g = vec![10];
            g.extend_from_slice(b"5.5.5-10.6.10-MariaDB\0");
            g.extend_from_slice(&7u32.to_le_bytes());
            g.extend_from_slice(b"abcdefgh\0");
            let caps: u32 = 0x1 | 0x2 | 0x4 | 0x8 | 0x200 | 0x2000 | 0x8000 | 0x10000 | 0x20000 | 0x80000 | 0x200000;
            g.extend_from_slice(&(caps as u16).to_le_bytes());
            g.push(45);
            g.extend_from_slice(&2u16.to_le_bytes());
            g.extend_from_slice(&((caps >> 16) as u16).to_le_bytes());
            g.push(21);
            g.extend_from_slice(&[0; 10]);
            g.extend_from_slice(b"ijklmnopqrst\0");
            g.extend_from_slice(b"mysql_native_password\0");
            send(&mut sock, &mut seq, &g).await;
            let _login = recv(&mut sock, &mut seq).await;
            // Switch to PAM's dialog with the first question.
            send(&mut sock, &mut seq, b"\xfedialog\0\x04Password: ").await;
            let a1 = recv(&mut sock, &mut seq).await;
            send(&mut sock, &mut seq, b"\x05Verification: ").await;
            let a2 = recv(&mut sock, &mut seq).await;
            let ok = a1 == b"pam-secret\0" && a2 == b"pam-secret\0";
            let mut e = vec![0xff];
            e.extend_from_slice(&1045u16.to_le_bytes());
            e.extend_from_slice(b"#28000");
            e.extend_from_slice(if ok { b"dialog answers ok" } else { b"dialog answers wrong" });
            send(&mut sock, &mut seq, &e).await;
        });
        (port, task)
    }

    /// Logs in to an account that requires a client certificate. Needs
    /// EVERYSQL_X509_TEST=host:port, EVERYSQL_CERT_DIR with the server's
    /// client-cert.pem and client-key.pem, and on the server:
    ///   CREATE USER 'x509_user'@'%' IDENTIFIED BY 'Test-pass-123' REQUIRE X509;
    #[tokio::test]
    #[ignore]
    async fn client_certificate_login() {
        let target = std::env::var("EVERYSQL_X509_TEST").unwrap();
        let dir = std::path::PathBuf::from(std::env::var("EVERYSQL_CERT_DIR").unwrap());
        let (host, port) = target.split_once(':').unwrap();
        let cfg = |cert: bool, key: bool| ConnectionConfig {
            host: host.into(),
            port: port.parse().unwrap(),
            user: "x509_user".into(),
            password: Some("Test-pass-123".into()),
            ssl: true,
            ssl_cert_file: if cert { dir.join("client-cert.pem").to_string_lossy().into() } else { String::new() },
            ssl_key_file: if key { dir.join("client-key.pem").to_string_lossy().into() } else { String::new() },
            ..Default::default()
        };
        let s = MysqlSession::connect(&cfg(true, true), None).await.unwrap_or_else(|e| panic!("with certificate: {e}"));
        let r = s.execute("SELECT CURRENT_USER(), @@ssl_cipher IS NOT NULL", 10).await.unwrap();
        assert!(format!("{r:?}").contains("x509_user"), "{r:?}");
        let e = MysqlSession::connect(&cfg(false, false), None).await.err().expect("must need the certificate");
        assert!(e.contains("Access denied"), "{e}");
        let e = MysqlSession::connect(&cfg(true, false), None).await.err().expect("key missing");
        assert!(e.contains("No private key"), "{e}");
    }

    #[tokio::test]
    async fn mariadb_pam_dialog_login() {
        for (pass, expect) in [("pam-secret", "dialog answers ok"), ("other", "dialog answers wrong")] {
            let (port, task) = fake_pam_server().await;
            let cfg = ConnectionConfig {
                host: "127.0.0.1".into(),
                port,
                user: "pam_user".into(),
                password: Some(pass.into()),
                ..Default::default()
            };
            let e = MysqlSession::connect(&cfg, None).await.err().expect("the fake server always refuses");
            assert!(e.contains(expect), "{pass}: {e}");
            task.await.unwrap();
        }
    }

    /// Logs in to a real server with accounts using the `sha256_password`
    /// plugin. Needs, on the server given by EVERYSQL_SHA256_TEST=host:port:
    ///   CREATE USER 'sha_user'@'%' IDENTIFIED WITH sha256_password BY 'Test-pass-123';
    ///   CREATE USER 'sha_empty'@'%' IDENTIFIED WITH sha256_password BY '';
    #[tokio::test]
    #[ignore]
    async fn sha256_password_login() {
        let target = std::env::var("EVERYSQL_SHA256_TEST").expect("set EVERYSQL_SHA256_TEST=host:port");
        let (host, port) = target.split_once(':').unwrap();
        let cfg = |user: &str, pass: &str, ssl: bool| ConnectionConfig {
            host: host.into(),
            port: port.parse().unwrap(),
            user: user.into(),
            password: Some(pass.into()),
            ssl,
            ..Default::default()
        };
        let maria = std::env::var("EVERYSQL_ED25519_TEST").is_ok();
        if maria {
            // MariaDB: CREATE USER 'ed_user'@'%' IDENTIFIED VIA ed25519 USING PASSWORD('Test-pass-123');
            let s = MysqlSession::connect(&cfg("ed_user", "Test-pass-123", false), None)
                .await
                .unwrap_or_else(|e| panic!("ed25519: {e}"));
            let r = s.execute("SELECT CURRENT_USER()", 10).await.unwrap();
            assert!(format!("{r:?}").contains("ed_user"), "{r:?}");
            let e = MysqlSession::connect(&cfg("ed_user", "wrong", false), None).await.err();
            assert!(e.expect("wrong password must fail").contains("Access denied"));
            return;
        }
        for ssl in [false, true] {
            // root: caching_sha2_password on MySQL 8, mysql_native_password on 5.7.
            MysqlSession::connect(&cfg("root", "", ssl), None)
                .await
                .unwrap_or_else(|e| panic!("root, ssl={ssl}: {e}"));
            let s = MysqlSession::connect(&cfg("sha_user", "Test-pass-123", ssl), None).await;
            let s = s.unwrap_or_else(|e| panic!("ssl={ssl}: {e}"));
            let r = s.execute("SELECT CURRENT_USER()", 10).await.unwrap();
            assert!(format!("{r:?}").contains("sha_user"), "ssl={ssl}: {r:?}");

            let wrong = MysqlSession::connect(&cfg("sha_user", "wrong", ssl), None).await;
            let e = wrong.err().expect("wrong password must fail");
            assert!(e.contains("Access denied"), "ssl={ssl}: {e}");

            MysqlSession::connect(&cfg("sha_empty", "", ssl), None)
                .await
                .unwrap_or_else(|e| panic!("empty password, ssl={ssl}: {e}"));
        }
    }
}
