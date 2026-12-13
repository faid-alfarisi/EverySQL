//! Saved connection profiles, kept in one JSON file.
//!
//! Portable mode (the default): a JSON file named after the executable
//! (`EverySQL.exe` → `EverySQL.json`) sits next to it and holds everything,
//! passwords included (encrypted, see `secret.rs`), plus the app settings, so
//! the folder can be copied to another machine as is. Copies of the exe under
//! other names in the same folder each get their own file.
//!
//! If that folder is not writable (for example Program Files or a read-only
//! AppImage), the file goes to the per-user config folder instead and
//! passwords go to the OS keychain.

use crate::db::{ConnectionConfig, DbResult, SECRET_FIELDS};
use std::collections::BTreeMap;
use crate::secret;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const KEYRING_SERVICE: &str = "EverySQL";
/// The file name used before 1.0; carried over to the new name on first run.
pub const OLD_PORTABLE_FILE: &str = "everysql-connections.json";
#[cfg(test)]
pub const PORTABLE_FILE: &str = "EverySQL.json";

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
    /// Main window size, position and maximized state from the last run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window: Option<crate::window::WindowState>,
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
    /// Tunnel passwords (sshPassword, sshPassphrase, httpPassword), always encrypted.
    #[serde(default, rename = "savedSecrets", skip_serializing_if = "BTreeMap::is_empty")]
    secrets: BTreeMap<String, String>,
}

impl StoredConnection {
    fn password(&self) -> DbResult<Option<String>> {
        self.saved_password.as_deref().map(secret::decrypt).transpose()
    }
    fn set_password(&mut self, pw: Option<String>) {
        self.saved_password = pw.map(|p| secret::encrypt(&p));
    }
    /// Copies the tunnel secrets into `cfg` (decrypted).
    fn fill_secrets(&self, cfg: &mut ConnectionConfig) -> DbResult<()> {
        for (name, enc) in &self.secrets {
            if let Some(slot) = cfg.secret_mut(name) {
                *slot = Some(secret::decrypt(enc)?);
            }
        }
        Ok(())
    }
    /// Takes the tunnel secrets out of `cfg` into the encrypted map:
    /// `None` keeps the saved one, `Some("")` removes it.
    fn take_secrets(&mut self, cfg: &mut ConnectionConfig) {
        for name in SECRET_FIELDS {
            if let Some(v) = cfg.secret_mut(name).and_then(Option::take) {
                if v.is_empty() {
                    self.secrets.remove(name);
                } else {
                    self.secrets.insert(name.to_string(), secret::encrypt(&v));
                }
            }
        }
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
            let path = dir.join(format!("{}.json", exe_stem()));
            if path.exists() || can_create(&path) {
                let store = ConfigStore { path, portable: true, lock: Mutex::new(()) };
                let old = dir.join(OLD_PORTABLE_FILE);
                if !store.path.exists() && old.exists() {
                    let _ = std::fs::copy(&old, &store.path);
                } else if !store.path.exists() && legacy.exists() {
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
            .map(|c| c.config.without_secrets())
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
        let mut cfg = stored.config.clone();
        cfg.password = saved.or_else(|| if self.portable { None } else { get_secret(id) });
        stored.fill_secrets(&mut cfg)?;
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
            secrets: existing.map(|i| store.connections[i].secrets.clone()).unwrap_or_default(),
        };
        entry.take_secrets(&mut cfg);
        entry.config = cfg.clone().without_secrets();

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
        Ok(cfg.without_secrets())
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

    pub fn window_state(&self) -> Option<crate::window::WindowState> {
        self.load().window
    }

    pub fn save_window_state(&self, state: crate::window::WindowState) -> DbResult<()> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        let mut store = self.load();
        if store.window == Some(state) {
            return Ok(());
        }
        store.window = Some(state);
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
            let mut e = StoredConnection { config: c.config.clone().without_secrets(), saved_password: None, secrets: BTreeMap::new() };
            if include_passwords {
                let mut full = self.get(&c.config.id)?;
                e.set_password(full.password.take().filter(|p| !p.is_empty()));
                e.take_secrets(&mut full);
            }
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
            let mut cfg = c.config.clone();
            c.fill_secrets(&mut cfg)?;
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

/// The executable's name without extension ("EverySQL", "EverySQL 1", "everysql").
/// For an AppImage, the AppImage file's name.
fn exe_stem() -> String {
    let mut exe = std::env::var_os("APPIMAGE").map(PathBuf::from).or_else(|| std::env::current_exe().ok());
    if cfg!(target_os = "macos") {
        // Name the file after the .app bundle the user sees, not the binary inside it.
        if let Some(app) = exe.as_deref().and_then(|e| e.ancestors().find(|p| p.extension().is_some_and(|x| x == "app"))) {
            exe = Some(app.to_path_buf());
        }
    }
    exe.as_deref()
        .and_then(Path::file_stem)
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "EverySQL".into())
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
    fn tunnel_secrets_are_encrypted_kept_and_cleared() {
        let s = temp_store("tunnel");
        let c = s
            .upsert(ConnectionConfig {
                ssh_enabled: true,
                ssh_password: Some("ssh-pw".into()),
                ssh_passphrase: Some("kp-77x".into()),
                http_password: Some("http-pw".into()),
                ..conn("t", Some("db-pw"))
            })
            .unwrap();
        assert!(c.ssh_password.is_none() && c.password.is_none(), "secrets must not go back to the UI");
        let text = std::fs::read_to_string(&s.path).unwrap();
        for secret in ["ssh-pw", "kp-77x", "http-pw", "db-pw"] {
            assert!(!text.contains(secret), "{secret} stored in plain text");
        }
        assert!(s.list()[0].ssh_password.is_none());
        let full = s.get(&c.id).unwrap();
        assert_eq!(full.ssh_password.as_deref(), Some("ssh-pw"));
        assert_eq!(full.ssh_passphrase.as_deref(), Some("kp-77x"));
        assert_eq!(full.http_password.as_deref(), Some("http-pw"));
        assert!(full.ssh_enabled);

        // Saving without secrets keeps them; "" clears just that one.
        s.upsert(ConnectionConfig { ssh_passphrase: Some(String::new()), ..c.clone() }).unwrap();
        let full = s.get(&c.id).unwrap();
        assert_eq!(full.ssh_password.as_deref(), Some("ssh-pw"));
        assert_eq!(full.ssh_passphrase, None);

        // Export with passwords, import elsewhere: tunnel secrets travel too.
        let file = s.path.with_file_name("e.json");
        s.export(&file, None, true).unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains("ssh-pw"));
        let b = temp_store("tunnel-imp");
        b.import(&file).unwrap();
        assert_eq!(b.get(&c.id).unwrap().http_password.as_deref(), Some("http-pw"));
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
