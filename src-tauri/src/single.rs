//! One running copy per data file. Starting EverySQL again on the same
//! `EverySQL.json` brings the open window forward instead; a portable copy in
//! another folder has its own data, so it may run next to this one.
//!
//! The first copy holds a lock file (the OS lets go of it even after a crash)
//! and listens on a local port. A later copy finds the lock taken, asks
//! through that port for the window to be shown, and exits.

use std::fs::{File, TryLockError};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const HELLO: &[u8] = b"everysql-show";
/// How long to wait for a copy that is still starting or closing.
const WAIT: Duration = Duration::from_secs(5);

/// Keeps the lock for as long as the app runs.
pub struct Lock(#[allow(dead_code)] File);

pub enum Claim {
    /// This is the only copy.
    First(Option<Lock>),
    /// Another copy has this data file (and was asked to show its window).
    Taken,
}

/// Claims `data_file`. `dir` is a per-user folder for the lock itself.
pub fn claim(app: &AppHandle, dir: &Path, data_file: &Path) -> Claim {
    let name = format!("{:016x}", file_id(data_file));
    let port_file = dir.join(format!("{name}.port"));
    let _ = std::fs::create_dir_all(dir);
    // Without a working lock, starting normally beats not starting at all.
    let Ok(file) = File::create(dir.join(format!("{name}.lock"))) else { return Claim::First(None) };
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => {
                listen(app.clone(), port_file);
                return Claim::First(Some(Lock(file)));
            }
            Err(TryLockError::Error(_)) => return Claim::First(None),
            Err(TryLockError::WouldBlock) => {}
        }
        if ask_to_show(&port_file).is_some() || start.elapsed() > WAIT {
            return Claim::Taken;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The same number for the same file, in every version of the app (FNV-1a).
fn file_id(path: &Path) -> u64 {
    // The file may not exist yet, but its folder does.
    let full = match (path.parent().and_then(|d| d.canonicalize().ok()), path.file_name()) {
        (Some(dir), Some(name)) => dir.join(name),
        _ => path.to_path_buf(),
    };
    let mut text = full.to_string_lossy().into_owned();
    if cfg!(windows) {
        text = text.to_lowercase();
    }
    text.bytes().fold(0xcbf29ce484222325, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3))
}

/// Waits for later copies and shows the window when one asks.
fn listen(app: AppHandle, port_file: PathBuf) {
    let Ok(listener) = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)) else { return };
    let Ok(addr) = listener.local_addr() else { return };
    let _ = std::fs::write(port_file, addr.port().to_string());
    std::thread::spawn(move || {
        for mut conn in listener.incoming().flatten() {
            let _ = conn.set_read_timeout(Some(Duration::from_secs(1)));
            let mut hello = [0; HELLO.len()];
            if conn.read_exact(&mut hello).is_err() || hello != HELLO {
                continue;
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
                let _ = conn.write_all(b"1");
            }
        }
    });
}

/// `Some` once the running copy confirmed it.
fn ask_to_show(port_file: &Path) -> Option<()> {
    let port: u16 = std::fs::read_to_string(port_file).ok()?.trim().parse().ok()?;
    let mut conn = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), Duration::from_secs(1)).ok()?;
    conn.set_read_timeout(Some(Duration::from_secs(1))).ok()?;
    conn.write_all(HELLO).ok()?;
    conn.read_exact(&mut [0]).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_file_same_id() {
        let dir = std::env::temp_dir();
        let a = file_id(&dir.join("EverySQL.json"));
        assert_eq!(a, file_id(&dir.join(".").join("EverySQL.json")));
        assert_ne!(a, file_id(&dir.join("Other.json")));
        #[cfg(windows)]
        assert_eq!(a, file_id(&dir.join("everysql.JSON")));
    }
}
