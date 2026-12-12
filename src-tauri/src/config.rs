//! Saved connection profiles. Profiles live in `connections.json` in the app's
//! config folder; passwords go to the OS keychain (Windows Credential Manager,
//! macOS Keychain, Secret Service on Linux).

use crate::db::{ConnectionConfig, DbResult};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const KEYRING_SERVICE: &str = "EverySQL";

#[derive(Serialize, Deserialize, Default)]
struct Store {
    connections: Vec<StoredConnection>,
}

#[derive(Serialize, Deserialize, Clone)]
struct StoredConnection {
    #[serde(flatten)]
    config: ConnectionConfig,
    /// Fallback when no OS keychain is available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plain_password: Option<String>,
}

pub struct ConfigStore {
    path: PathBuf,
}

impl ConfigStore {
    pub fn new(dir: PathBuf) -> Self {
        ConfigStore { path: dir.join("connections.json") }
    }

    fn load(&self) -> Store {
        std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn save(&self, store: &Store) -> DbResult<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
        std::fs::write(&self.path, json).map_err(|e| e.to_string())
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
        cfg.password = stored.plain_password.or_else(|| get_secret(id));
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
        if cfg.id.is_empty() {
            cfg.id = uuid::Uuid::new_v4().to_string();
        }
        let mut store = self.load();
        let existing = store.connections.iter().position(|c| c.config.id == cfg.id);
        let mut plain_password = existing.and_then(|i| store.connections[i].plain_password.clone());

        if let Some(pw) = cfg.password.take() {
            plain_password = None;
            if pw.is_empty() {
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

    pub fn delete(&self, id: &str) -> DbResult<()> {
        let mut store = self.load();
        store.connections.retain(|c| c.config.id != id);
        delete_secret(id);
        self.save(&store)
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
