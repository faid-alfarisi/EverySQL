//! Saved connection profiles, kept in one JSON file.
//!
//! Portable mode (the default): `everysql-connections.json` sits next to the
//! executable and holds everything, passwords included, so the folder can be
//! copied to another machine as is.
//!
//! If that folder is not writable (for example Program Files or a read-only
//! AppImage), the file goes to the per-user config folder instead and
//! passwords go to the OS keychain.

use crate::db::{ConnectionConfig, DbResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const KEYRING_SERVICE: &str = "EverySQL";
pub const PORTABLE_FILE: &str = "everysql-connections.json";

#[derive(Serialize, Deserialize, Default)]
struct Store {
    /// Folders that exist even when empty ("a/b" paths).
    #[serde(default)]
    folders: Vec<String>,
    #[serde(default)]
    connections: Vec<StoredConnection>,
}

#[derive(Serialize, Deserialize, Clone)]
struct StoredConnection {
    #[serde(flatten)]
    config: ConnectionConfig,
    /// Portable mode, or no OS keychain available.
    #[serde(default, rename = "savedPassword", alias = "plain_password", skip_serializing_if = "Option::is_none")]
    plain_password: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StoreInfo {
    pub path: String,
    pub portable: bool,
}

pub struct ConfigStore {
    path: PathBuf,
    portable: bool,
    /// Serializes read-modify-write cycles.
    lock: Mutex<()>,
}

impl ConfigStore {
    pub fn new(user_config_dir: PathBuf) -> Self {
        let legacy = user_config_dir.join("connections.json");
        if let Some(dir) = portable_dir() {
            let path = dir.join(PORTABLE_FILE);
            if path.exists() || can_create(&path) {
                let store = ConfigStore { path, portable: true, lock: Mutex::new(()) };
                if !store.path.exists() && legacy.exists() {
                    store.migrate_from(&legacy);
                }
                return store;
            }
        }
        ConfigStore { path: legacy, portable: false, lock: Mutex::new(()) }
    }

    pub fn info(&self) -> StoreInfo {
        StoreInfo { path: self.path.to_string_lossy().into_owned(), portable: self.portable }
    }

    /// Copies profiles saved by an older, non-portable run into the portable file.
    fn migrate_from(&self, legacy: &Path) {
        let Some(mut old) = read_store(legacy) else { return };
        for c in &mut old.connections {
            if c.plain_password.is_none() {
                c.plain_password = get_secret(&c.config.id);
            }
        }
        let _ = self.save(&old);
    }

    fn load(&self) -> Store {
        read_store(&self.path).unwrap_or_default()
    }

    fn save(&self, store: &Store) -> DbResult<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
        // Write then rename, so a crash never leaves a half-written file.
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.path).map_err(|e| e.to_string())
    }

    /// All profiles, without passwords.
    pub fn list(&self) -> Vec<ConnectionConfig> {
        self.load()
            .connections
            .into_iter()
            .map(|c| ConnectionConfig { password: None, ..c.config })
            .collect()
    }

    /// The profile with its password filled in, ready to connect.
    pub fn get(&self, id: &str) -> DbResult<ConnectionConfig> {
        let stored = self
            .load()
            .connections
            .into_iter()
            .find(|c| c.config.id == id)
            .ok_or_else(|| format!("Connection {id} not found"))?;
        let mut cfg = stored.config;
        cfg.password = stored.plain_password.or_else(|| if self.portable { None } else { get_secret(id) });
        Ok(cfg)
    }

    /// Fills a missing password from the saved profile (used by "Test").
    pub fn with_saved_password(&self, mut cfg: ConnectionConfig) -> ConnectionConfig {
        if cfg.password.is_none() && !cfg.id.is_empty() {
            if let Ok(saved) = self.get(&cfg.id) {
                cfg.password = saved.password;
            }
        }
        cfg
    }

    /// Inserts or updates a profile. `password: None` keeps the saved one,
    /// `Some("")` removes it.
    pub fn upsert(&self, mut cfg: ConnectionConfig) -> DbResult<ConnectionConfig> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        if cfg.id.is_empty() {
            cfg.id = uuid::Uuid::new_v4().to_string();
        }
        let mut store = self.load();
        let existing = store.connections.iter().position(|c| c.config.id == cfg.id);
        let mut plain_password = existing.and_then(|i| store.connections[i].plain_password.clone());

        if let Some(pw) = cfg.password.take() {
            plain_password = None;
            if self.portable {
                plain_password = (!pw.is_empty()).then_some(pw);
            } else if pw.is_empty() {
                delete_secret(&cfg.id);
            } else if set_secret(&cfg.id, &pw).is_err() {
                plain_password = Some(pw);
            }
        }

        let entry = StoredConnection { config: cfg.clone(), plain_password };
        match existing {
            Some(i) => store.connections[i] = entry,
            None => store.connections.push(entry),
        }
        self.save(&store)?;
        Ok(cfg)
    }

    /// Moves connections to a folder ("" = top level).
    pub fn set_folder(&self, ids: &[String], folder: &str) -> DbResult<()> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        let mut store = self.load();
        for c in &mut store.connections {
            if ids.contains(&c.config.id) {
                c.config.folder = folder.to_string();
            }
        }
        self.save(&store)
    }

    pub fn folders(&self) -> Vec<String> {
        let store = self.load();
        let mut all: Vec<String> = store.folders;
        for c in &store.connections {
            all.push(c.config.folder.clone());
        }
        // Include every parent of "a/b/c".
        let mut out: Vec<String> = Vec::new();
        for f in all.into_iter().filter(|f| !f.is_empty()) {
            let parts: Vec<&str> = f.split('/').collect();
            for k in 1..=parts.len() {
                let p = parts[..k].join("/");
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
        out.sort_by_key(|a| a.to_lowercase());
        out
    }

    pub fn create_folder(&self, path: &str) -> DbResult<()> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        let mut store = self.load();
        if !path.is_empty() && !store.folders.iter().any(|f| f == path) {
            store.folders.push(path.to_string());
        }
        self.save(&store)
    }

    /// Renames (or moves, when `to` has another parent) a folder with its sub-folders.
    /// `to = ""` dissolves it: its contents move to the top level.
    pub fn rename_folder(&self, from: &str, to: &str) -> DbResult<()> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        let mut store = self.load();
        let prefix = format!("{from}/");
        let remap = |f: &str| -> Option<String> {
            if f == from {
                Some(to.to_string())
            } else {
                f.strip_prefix(&prefix)
                    .map(|rest| if to.is_empty() { rest.to_string() } else { format!("{to}/{rest}") })
            }
        };
        for c in &mut store.connections {
            if let Some(n) = remap(&c.config.folder) {
                c.config.folder = n;
            }
        }
        let mut folders: Vec<String> = Vec::new();
        for f in &store.folders {
            let n = remap(f).unwrap_or_else(|| f.clone());
            if !n.is_empty() && !folders.contains(&n) {
                folders.push(n);
            }
        }
        store.folders = folders;
        self.save(&store)
    }

    /// Deletes a folder; its connections and sub-folders move to its parent.
    pub fn delete_folder(&self, path: &str) -> DbResult<()> {
        let parent = path.rsplit_once('/').map(|(p, _)| p.to_string()).unwrap_or_default();
        self.rename_folder(path, &parent)
    }

    pub fn delete(&self, id: &str) -> DbResult<()> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        let mut store = self.load();
        store.connections.retain(|c| c.config.id != id);
        if !self.portable {
            delete_secret(id);
        }
        self.save(&store)
    }
}

fn read_store(path: &Path) -> Option<Store> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// The folder a portable install lives in: next to the exe on Windows, next
/// to the `.app` bundle on macOS, next to the `.AppImage` file on Linux.
fn portable_dir() -> Option<PathBuf> {
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
        return PathBuf::from(appimage).parent().map(Path::to_path_buf);
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.to_path_buf();
    if cfg!(target_os = "macos") {
        // .../EverySQL.app/Contents/MacOS/everysql
        if let Some(app) = dir.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")) {
            return app.parent().map(Path::to_path_buf);
        }
    }
    Some(dir)
}

fn can_create(path: &Path) -> bool {
    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(_) => {
            let _ = std::fs::remove_file(path);
            true
        }
        Err(_) => false,
    }
}

fn entry(id: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, id).ok()
}

fn get_secret(id: &str) -> Option<String> {
    entry(id)?.get_password().ok()
}

fn set_secret(id: &str, pw: &str) -> Result<(), ()> {
    entry(id).ok_or(())?.set_password(pw).map_err(|_| ())
}

fn delete_secret(id: &str) {
    if let Some(e) = entry(id) {
        let _ = e.delete_credential();
    }
}
