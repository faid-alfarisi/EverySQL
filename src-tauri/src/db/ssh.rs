//! SSH tunnel: logs in to an SSH server and forwards a local port on
//! 127.0.0.1 to the database host and port as seen from that server. The
//! database driver then connects to the local port as if the database were
//! local. The tunnel lives as long as the session that uses it.

use super::{ConnectionConfig, DbResult};
use russh::client::{self, Handle, Handler};
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg};
use russh::keys::PublicKeyOrCertificate;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

struct Client;

impl Handler for Client {
    type Error = russh::Error;

    // Like Navicat, the server's host key is not checked against a known
    // list: the tunnel is still encrypted, but a spoofed server is not detected.
    async fn check_server_key(&mut self, _key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

pub struct SshTunnel {
    pub local_port: u16,
    accept: JoinHandle<()>,
    _session: Arc<Handle<Client>>,
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

impl SshTunnel {
    /// Connects and authenticates, then forwards a free local port to
    /// `target_host:target_port` on the server side.
    pub async fn open(cfg: &ConnectionConfig, target_host: &str, target_port: u16) -> DbResult<SshTunnel> {
        let host = cfg.ssh_host.trim();
        if host.is_empty() {
            return Err("SSH tunnel: enter the SSH server host".into());
        }
        let port = if cfg.ssh_port == 0 { 22 } else { cfg.ssh_port };
        let config = Arc::new(client::Config {
            inactivity_timeout: None,
            keepalive_interval: Some(Duration::from_secs(30)),
            ..Default::default()
        });
        let mut session = tokio::time::timeout(Duration::from_secs(20), client::connect(config, (host, port), Client))
            .await
            .map_err(|_| format!("SSH tunnel: timed out connecting to {host}:{port}"))?
            .map_err(|e| format!("SSH tunnel: cannot connect to {host}:{port}: {e}"))?;

        let user = cfg.ssh_user.trim();
        if user.is_empty() {
            return Err("SSH tunnel: enter the SSH user name".into());
        }
        let ok = if cfg.ssh_auth == "key" {
            let file = cfg.ssh_key_file.trim();
            if file.is_empty() {
                return Err("SSH tunnel: choose a private key file".into());
            }
            let passphrase = cfg.ssh_passphrase.as_deref().filter(|p| !p.is_empty());
            let key = load_secret_key(file, passphrase).map_err(|e| format!("SSH tunnel: cannot read the private key: {e}"))?;
            let hash = session.best_supported_rsa_hash().await.map_err(ssh_err)?.flatten();
            session
                .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(ssh_err)?
                .success()
        } else {
            let pw = cfg.ssh_password.clone().unwrap_or_default();
            session.authenticate_password(user, pw).await.map_err(ssh_err)?.success()
        };
        if !ok {
            return Err(format!("SSH tunnel: the server refused the login for {user}"));
        }

        // Check the database is reachable from the server now, so a wrong
        // host or port fails here with a clear message.
        let probe = session
            .channel_open_direct_tcpip(target_host, target_port as u32, "127.0.0.1", 0)
            .await
            .map_err(|e| format!("SSH tunnel: the SSH server cannot reach {target_host}:{target_port}: {e}"))?;
        drop(probe);

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| e.to_string())?;
        let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let session = Arc::new(session);
        let target_host = target_host.to_string();
        let s = session.clone();
        let accept = tokio::spawn(async move {
            while let Ok((mut socket, peer)) = listener.accept().await {
                let s = s.clone();
                let target_host = target_host.clone();
                tokio::spawn(async move {
                    let Ok(channel) = s
                        .channel_open_direct_tcpip(target_host, target_port as u32, peer.ip().to_string(), peer.port() as u32)
                        .await
                    else {
                        return;
                    };
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                });
            }
        });
        Ok(SshTunnel { local_port, accept, _session: session })
    }
}

fn ssh_err(e: russh::Error) -> String {
    format!("SSH tunnel: {e}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::{self, Auth, Msg, Session};
    use russh::Channel;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A tiny SSH server: user "tester", password "pw" or any key; forwards direct-tcpip.
    struct Server;
    impl server::Handler for Server {
        type Error = russh::Error;
        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            Ok(if user == "tester" && password == "pw" { Auth::Accept } else { Auth::reject() })
        }
        async fn auth_publickey(&mut self, user: &str, _key: server::VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
            Ok(if user == "tester" { Auth::Accept } else { Auth::reject() })
        }
        async fn channel_open_direct_tcpip(
            &mut self,
            channel: Channel<Msg>,
            host: &str,
            port: u32,
            _orig: &str,
            _orig_port: u32,
            reply: server::ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            let Ok(mut tcp) = tokio::net::TcpStream::connect((host, port as u16)).await else { return Ok(()) };
            reply.accept().await;
            tokio::spawn(async move {
                let mut stream = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
            });
            Ok(())
        }
    }

    fn keygen(dir: &std::path::Path, name: &str, passphrase: &str) -> Option<std::path::PathBuf> {
        let path = dir.join(name);
        let ok = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", passphrase, "-f"])
            .arg(&path)
            .status()
            .ok()?
            .success();
        ok.then_some(path)
    }

    /// Needs `ssh-keygen` on PATH: `cargo test -- --ignored ssh_tunnel`.
    #[tokio::test]
    #[ignore]
    async fn ssh_tunnel_forwards_to_the_database_port() {
        let dir = std::env::temp_dir().join(format!("everysql-ssh-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let host_key = keygen(&dir, "host", "").expect("ssh-keygen");
        let user_key = keygen(&dir, "user", "secret phrase").unwrap();

        // The "database": echoes back what it receives, upper-cased.
        let db = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let db_port = db.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = db.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 64];
                    while let Ok(n) = s.read(&mut buf).await {
                        if n == 0 { break; }
                        let _ = s.write_all(&buf[..n].to_ascii_uppercase()).await;
                    }
                });
            }
        });

        // The SSH server.
        let key = load_secret_key(&host_key, None).unwrap();
        let config = Arc::new(server::Config { keys: vec![key], ..Default::default() });
        let ssh = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ssh_port = ssh.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((s, _)) = ssh.accept().await {
                let _ = server::run_stream(config.clone(), s, Server).await;
            }
        });

        let base = ConnectionConfig {
            ssh_enabled: true,
            ssh_host: "127.0.0.1".into(),
            ssh_port,
            ssh_user: "tester".into(),
            ..Default::default()
        };
        let roundtrip = |port: u16| async move {
            let mut c = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            c.write_all(b"select 1").await.unwrap();
            let mut buf = [0u8; 8];
            c.read_exact(&mut buf).await.unwrap();
            buf
        };

        // Password login.
        let cfg = ConnectionConfig { ssh_auth: "password".into(), ssh_password: Some("pw".into()), ..base.clone() };
        let t = SshTunnel::open(&cfg, "127.0.0.1", db_port).await.unwrap();
        assert_eq!(&roundtrip(t.local_port).await, b"SELECT 1");
        // Several connections through one tunnel.
        assert_eq!(&roundtrip(t.local_port).await, b"SELECT 1");

        // Encrypted private key with its passphrase.
        let cfg = ConnectionConfig {
            ssh_auth: "key".into(),
            ssh_key_file: user_key.to_string_lossy().into(),
            ssh_passphrase: Some("secret phrase".into()),
            ..base.clone()
        };
        let t2 = SshTunnel::open(&cfg, "127.0.0.1", db_port).await.unwrap();
        assert_eq!(&roundtrip(t2.local_port).await, b"SELECT 1");

        // Wrong password, wrong passphrase, unreachable database port.
        let bad = ConnectionConfig { ssh_auth: "password".into(), ssh_password: Some("nope".into()), ..base.clone() };
        assert!(SshTunnel::open(&bad, "127.0.0.1", db_port).await.err().unwrap().contains("refused the login"));
        let bad = ConnectionConfig { ssh_passphrase: Some("wrong".into()), ..cfg.clone() };
        assert!(SshTunnel::open(&bad, "127.0.0.1", db_port).await.err().unwrap().contains("private key"));
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        let err = SshTunnel::open(&cfg, "127.0.0.1", closed).await.err().unwrap();
        assert!(err.contains("cannot reach"), "{err}");

        // Dropping the tunnel closes the local port.
        let port = t.local_port;
        drop(t);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }
}
