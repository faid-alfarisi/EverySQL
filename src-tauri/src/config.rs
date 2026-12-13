//! Saved connection profiles, kept in one JSON file.
//!
//! Portable mode (the default): `everysql-connections.json` sits next to the
//! executable and holds everything, passwords included (encrypted, see
//! `secret.rs`), plus the app settings, so the folder can be copied to
//! another machine as is.
//!
//! If that folder is not writable (for example Program Files or a read-only
//! AppImage), the file goes to the per-user config folder instead and
//! passwords go to the OS keychain.

use crate::db::{ConnectionConfig, DbResult};
use crate::secret;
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
    /// App settings, shaped by the frontend (theme, page size, ...).
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    settings: serde_json::Value,
}

/// What `import_connections` did.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub added: usize,
    pub updated: usize,
}

#[derive(Serialize, Deserialize, Clone)]
struct StoredConnection {
    #[serde(flatten)]
    config: ConnectionConfig,
    /// Portable mode, or no OS keychain available. Encrypted (`enc:v1:...`);
    /// older files may still hold plain text, which is encrypted on the next save.
    #[serde(default, rename = "savedPassword", alias = "plain_password", skip_serializing_if = "Option::is_none")]
    saved_password: Option<String>,
}

impl StoredConnection {
    fn password(&self) -> DbResult<Option<String>> {
        self.saved_password.as_deref().map(secret::decrypt).transpose()
    }
    fn set_password(&mut self, pw: Option<String>) {
        self.saved_password = pw.map(|p| secret::encrypt(&p));
    }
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
                store.encrypt_plain_passwords();
                return store;
            }
        }
        let store = ConfigStore { path: legacy, portable: false, lock: Mutex::new(()) };
        store.encrypt_plain_passwords();
        store
    }

    /// Re-saves passwords an older version stored as plain text.
    fn encrypt_plain_passwords(&self) {
        let Some(mut store) = read_store(&self.path) else { return };
        let mut changed = false;
        for c in &mut store.connections {
            if let Some(p) = c.saved_password.clone().filter(|p| !secret::is_encrypted(p)) {
                c.set_password(Some(p));
                changed = true;
            }
        }
        if changed {
            let _ = self.save(&store);
        }
    }

    pub fn info(&self) -> StoreInfo {
        StoreInfo { path: self.path.to_string_lossy().into_owned(), portable: self.portable }
    }

    /// Copies profiles saved by an older, non-portable run into the portable file.
    fn migrate_from(&self, legacy: &Path) {
        let Some(mut old) = read_store(legacy) else { return };
        for c in &mut old.connections {
            if c.saved_password.is_none() {
                let pw = get_secret(&c.config.id);
                c.set_password(pw);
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
        let saved = stored.password()?;
        let mut cfg = stored.config;
        cfg.password = saved.or_else(|| if self.portable { None } else { get_secret(id) });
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
        let mut entry = StoredConnection {
            config: cfg.clone(),
            saved_password: existing.and_then(|i| store.connections[i].saved_password.clone()),
        };
        entry.config.password = None;

        if let Some(pw) = cfg.password.take() {
            entry.saved_password = None;
            if self.portable {
                entry.set_password((!pw.is_empty()).then_some(pw));
            } else if pw.is_empty() {
                delete_secret(&cfg.id);
            } else if set_secret(&cfg.id, &pw).is_err() {
                entry.set_password(Some(pw));
            }
        }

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

    pub fn settings(&self) -> serde_json::Value {
        self.load().settings
    }

    pub fn save_settings(&self, settings: serde_json::Value) -> DbResult<()> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        let mut store = self.load();
        store.settings = settings;
        self.save(&store)
    }

    /// Writes connections (all, or `ids`) with their folders to `path`.
    /// Passwords, when included, are encrypted the same way as in the store.
    pub fn export(&self, path: &Path, ids: Option<&[String]>, include_passwords: bool) -> DbResult<usize> {
        let store = self.load();
        let mut out = Store::default();
        for c in store.connections {
            if ids.is_some_and(|ids| !ids.contains(&c.config.id)) {
                continue;
            }
            let pw = if include_passwords { self.get(&c.config.id)?.password } else { None };
            let mut e = StoredConnection { config: ConnectionConfig { password: None, ..c.config }, saved_password: None };
            e.set_password(pw.filter(|p| !p.is_empty()));
            out.connections.push(e);
        }
        let mut folders: Vec<String> = out.connections.iter().map(|c| c.config.folder.clone()).filter(|f| !f.is_empty()).collect();
        if ids.is_none() {
            folders.extend(store.folders);
        }
        folders.sort();
        folders.dedup();
        out.folders = folders;
        let count = out.connections.len();
        let mut json = serde_json::to_value(&out).map_err(|e| e.to_string())?;
        if let Some(obj) = json.as_object_mut() {
            obj.insert("app".into(), "EverySQL".into());
            obj.insert("kind".into(), "connections".into());
            obj.insert("version".into(), 1.into());
        }
        let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
        std::fs::write(path, text).map_err(|e| e.to_string())?;
        Ok(count)
    }

    /// Adds the connections in an exported file (or another EverySQL
    /// connections file). One with the same id as an existing connection
    /// replaces it.
    pub fn import(&self, path: &Path) -> DbResult<ImportSummary> {
        let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
        let incoming: Store = serde_json::from_str(&text).map_err(|e| format!("Not an EverySQL connections file: {e}"))?;
        if incoming.connections.is_empty() && incoming.folders.is_empty() {
            return Err("The file has no connections".into());
        }
        let existing: Vec<String> = self.load().connections.into_iter().map(|c| c.config.id).collect();
        let mut summary = ImportSummary { added: 0, updated: 0 };
        for f in &incoming.folders {
            self.create_folder(f)?;
        }
        for c in incoming.connections {
            let pw = c.password()?;
            let mut cfg = c.config;
            if existing.contains(&cfg.id) {
                summary.updated += 1;
            } else {
                summary.added += 1;
            }
            // No password in the file: keep the one already saved for this id.
            cfg.password = pw.or(cfg.password);
            self.upsert(cfg)?;
        }
        Ok(summary)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store(name: &str) -> ConfigStore {
        let dir = std::env::temp_dir().join(format!("everysql-test-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        ConfigStore { path: dir.join(PORTABLE_FILE), portable: true, lock: Mutex::new(()) }
    }

    fn conn(name: &str, pw: Option<&str>) -> ConnectionConfig {
        ConnectionConfig { name: name.into(), host: "localhost".into(), password: pw.map(Into::into), folder: "Work".into(), ..Default::default() }
    }

    #[test]
    fn passwords_are_encrypted_on_disk_and_decrypted_to_connect() {
        let s = temp_store("enc");
        let c = s.upsert(conn("a", Some("hunter2"))).unwrap();
        let text = std::fs::read_to_string(&s.path).unwrap();
        assert!(!text.contains("hunter2"), "{text}");
        assert!(text.contains("enc:v1:"));
        assert_eq!(s.get(&c.id).unwrap().password.as_deref(), Some("hunter2"));
        assert!(s.list()[0].password.is_none());
        // None keeps the saved password, "" removes it.
        s.upsert(ConnectionConfig { password: None, ..c.clone() }).unwrap();
        assert_eq!(s.get(&c.id).unwrap().password.as_deref(), Some("hunter2"));
        s.upsert(ConnectionConfig { password: Some(String::new()), ..c.clone() }).unwrap();
        assert_eq!(s.get(&c.id).unwrap().password, None);
    }

    #[test]
    fn old_plain_passwords_get_encrypted() {
        let s = temp_store("legacy");
        std::fs::write(&s.path, r#"{"connections":[{"id":"x","name":"old","savedPassword":"plain!"}]}"#).unwrap();
        assert_eq!(s.get("x").unwrap().password.as_deref(), Some("plain!"));
        s.encrypt_plain_passwords();
        let text = std::fs::read_to_string(&s.path).unwrap();
        assert!(!text.contains("plain!") && text.contains("enc:v1:"));
        assert_eq!(s.get("x").unwrap().password.as_deref(), Some("plain!"));
    }

    #[test]
    fn settings_round_trip_and_keep_connections() {
        let s = temp_store("settings");
        s.upsert(conn("a", None)).unwrap();
        s.save_settings(serde_json::json!({"theme":"dark","pageSize":500})).unwrap();
        assert_eq!(s.settings()["theme"], "dark");
        assert_eq!(s.list().len(), 1);
    }

    #[test]
    fn export_then_import_elsewhere() {
        let a = temp_store("exp");
        let c1 = a.upsert(conn("one", Some("p1"))).unwrap();
        a.upsert(conn("two", None)).unwrap();
        let file = a.path.with_file_name("export.json");

        assert_eq!(a.export(&file, None, true).unwrap(), 2);
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("\"kind\": \"connections\"") && !text.contains("p1"));

        let b = temp_store("imp");
        let r = b.import(&file).unwrap();
        assert_eq!((r.added, r.updated), (2, 0));
        assert_eq!(b.get(&c1.id).unwrap().password.as_deref(), Some("p1"));
        assert_eq!(b.folders(), vec!["Work".to_string()]);
        // Importing again updates instead of duplicating.
        let r = b.import(&file).unwrap();
        assert_eq!((r.added, r.updated), (0, 2));
        assert_eq!(b.list().len(), 2);

        // Without passwords, an import keeps the password already saved.
        a.export(&file, Some(&[c1.id.clone()]), false).unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains("savedPassword"));
        b.import(&file).unwrap();
        assert_eq!(b.get(&c1.id).unwrap().password.as_deref(), Some("p1"));

        assert!(b.import(&a.path.with_file_name("missing.json")).is_err());
        std::fs::write(&file, "{}").unwrap();
        assert!(b.import(&file).is_err());
    }
}
