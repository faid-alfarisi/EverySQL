mod config;
mod db;
mod secret;
mod single;
mod split;
mod update;
mod window;

use config::ConfigStore;
use db::{ConnectionConfig, DbResult, QueryResult, Session};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tokio::sync::{watch, Mutex};

struct AppState {
    store: ConfigStore,
    /// Open sessions keyed by "connection id \u{1} database".
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// One gate per session key while it connects: two requests for the same
    /// key share one connect, and a slow server never holds up the others.
    connecting: std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Per connection id, bumped by `cancel_connect` to abort connects in progress.
    connect_cancels: std::sync::Mutex<HashMap<String, watch::Sender<u64>>>,
    /// Set by `cancel_file` to stop a running `execute_file`.
    cancel: AtomicBool,
}

const CONNECT_CANCELLED: &str = "Connection cancelled";

fn session_key(id: &str, database: Option<&str>) -> String {
    format!("{id}\u{1}{}", database.unwrap_or(""))
}

impl AppState {
    async fn open_session(&self, key: &str) -> Option<Arc<Session>> {
        self.sessions.lock().await.get(key).filter(|s| !s.is_closed()).cloned()
    }

    async fn session(&self, id: &str, database: Option<&str>) -> DbResult<Arc<Session>> {
        let key = session_key(id, database);
        if let Some(s) = self.open_session(&key).await {
            return Ok(s);
        }
        // Subscribe first, so a cancel while waiting at the gate counts too.
        let mut cancelled = self.connect_cancel_rx(id);
        let gate = self.connecting.lock().unwrap().entry(key.clone()).or_default().clone();
        let _turn = tokio::select! {
            g = gate.lock() => g,
            _ = cancelled.changed() => return Err(CONNECT_CANCELLED.into()),
        };
        // Someone else may have connected while this one waited.
        if let Some(s) = self.open_session(&key).await {
            return Ok(s);
        }
        let cfg = self.store.get(id)?;
        let session = tokio::select! {
            r = Session::connect(&cfg, database) => Arc::new(r?),
            _ = cancelled.changed() => return Err(CONNECT_CANCELLED.into()),
        };
        self.sessions.lock().await.insert(key, session.clone());
        Ok(session)
    }

    fn connect_cancel_rx(&self, id: &str) -> watch::Receiver<u64> {
        let mut map = self.connect_cancels.lock().unwrap();
        map.entry(id.to_string()).or_insert_with(|| watch::channel(0).0).subscribe()
    }

    /// Aborts every connect in progress for this connection.
    fn cancel_connects(&self, id: &str) {
        if let Some(tx) = self.connect_cancels.lock().unwrap().get(id) {
            tx.send_modify(|n| *n += 1);
        }
    }
}

#[tauri::command]
fn list_connections(state: tauri::State<'_, AppState>) -> Vec<ConnectionConfig> {
    state.store.list()
}

#[tauri::command]
async fn save_connection(
    state: tauri::State<'_, AppState>,
    config: ConnectionConfig,
) -> DbResult<ConnectionConfig> {
    let id = config.id.clone();
    let saved = state.store.upsert(config)?;
    if !id.is_empty() {
        drop_sessions(&state, &id).await;
    }
    Ok(saved)
}

#[tauri::command]
async fn delete_connection(state: tauri::State<'_, AppState>, id: String) -> DbResult<()> {
    drop_sessions(&state, &id).await;
    state.store.delete(&id)
}

#[tauri::command]
async fn test_connection(state: tauri::State<'_, AppState>, config: ConnectionConfig) -> DbResult<String> {
    let cfg = state.store.with_saved_password(config);
    let session = Session::connect(&cfg, None).await?;
    session.server_version().await
}

#[tauri::command]
async fn disconnect(state: tauri::State<'_, AppState>, id: String) -> DbResult<()> {
    drop_sessions(&state, &id).await;
    Ok(())
}

/// Closes this app's own sessions that sit on `database` (and the default
/// session, which may too), so the database can be dropped.
#[tauri::command]
async fn close_database_sessions(state: tauri::State<'_, AppState>, id: String, database: String) -> DbResult<()> {
    let keys = [session_key(&id, Some(&database)), session_key(&id, None)];
    state.sessions.lock().await.retain(|k, _| !keys.contains(k));
    Ok(())
}

/// Stops connecting to a server that is slow to answer (the "Connecting..." row).
#[tauri::command]
fn cancel_connect(state: tauri::State<'_, AppState>, id: String) {
    state.cancel_connects(&id);
}

async fn drop_sessions(state: &AppState, id: &str) {
    state.cancel_connects(id);
    let prefix = format!("{id}\u{1}");
    state.sessions.lock().await.retain(|k, _| !k.starts_with(&prefix));
}

/// Runs SQL against a connection. With `split` the text is broken into
/// statements and run one by one; otherwise it is sent as a single statement.
#[tauri::command]
async fn execute(
    state: tauri::State<'_, AppState>,
    id: String,
    database: Option<String>,
    sql: String,
    split: Option<bool>,
    max_rows: Option<usize>,
) -> DbResult<Vec<QueryResult>> {
    let database = database.filter(|d| !d.is_empty());
    let session = state.session(&id, database.as_deref()).await?;
    let driver = state.store.get(&id)?.driver()?;
    let statements = if split.unwrap_or(true) {
        split::split_statements(&sql, driver)
    } else {
        let s = sql.trim().to_string();
        if s.is_empty() { vec![] } else { vec![s] }
    };
    if statements.is_empty() {
        return Err("Nothing to run".into());
    }
    Ok(session.execute_all(statements, max_rows.unwrap_or(5000)).await)
}

#[tauri::command]
fn store_info(state: tauri::State<'_, AppState>) -> config::StoreInfo {
    state.store.info()
}

#[tauri::command]
fn show_data_file(state: tauri::State<'_, AppState>) -> DbResult<()> {
    update::show_in_folder(state.store.info().path.as_ref())
}

#[tauri::command]
fn install_kind() -> String {
    update::install_kind()
}

#[tauri::command]
fn open_release_link(url: String) -> DbResult<()> {
    update::open_release_link(&url)
}

#[tauri::command]
fn get_settings(state: tauri::State<'_, AppState>) -> serde_json::Value {
    state.store.settings()
}

#[tauri::command]
fn save_settings(state: tauri::State<'_, AppState>, settings: serde_json::Value) -> DbResult<()> {
    state.store.save_settings(settings)
}

#[tauri::command]
fn export_connections(
    state: tauri::State<'_, AppState>,
    path: String,
    ids: Option<Vec<String>>,
    include_passwords: bool,
) -> DbResult<usize> {
    state.store.export(std::path::Path::new(&path), ids.as_deref(), include_passwords)
}

#[tauri::command]
fn import_connections(state: tauri::State<'_, AppState>, path: String) -> DbResult<config::ImportSummary> {
    state.store.import(std::path::Path::new(&path))
}

#[tauri::command]
fn set_folder(state: tauri::State<'_, AppState>, ids: Vec<String>, folder: String) -> DbResult<()> {
    state.store.set_folder(&ids, folder.trim().trim_matches('/'))
}

#[tauri::command]
fn list_folders(state: tauri::State<'_, AppState>) -> Vec<String> {
    state.store.folders()
}

#[tauri::command]
fn create_folder(state: tauri::State<'_, AppState>, path: String) -> DbResult<()> {
    state.store.create_folder(path.trim().trim_matches('/'))
}

#[tauri::command]
fn delete_folder(state: tauri::State<'_, AppState>, path: String) -> DbResult<()> {
    state.store.delete_folder(&path)
}

#[tauri::command]
fn rename_folder(state: tauri::State<'_, AppState>, from: String, to: String) -> DbResult<()> {
    state.store.rename_folder(&from, to.trim().trim_matches('/'))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct FileProgress {
    done: usize,
    total: usize,
    failed: usize,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct FileError {
    index: usize,
    sql: String,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileSummary {
    total: usize,
    executed: usize,
    failed: usize,
    cancelled: bool,
    errors: Vec<FileError>,
    elapsed_ms: u64,
}

/// Runs a .sql file statement by statement, emitting `sqlfile-progress` events.
#[tauri::command]
async fn execute_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: String,
    database: Option<String>,
    path: String,
    continue_on_error: bool,
) -> DbResult<FileSummary> {
    let started = Instant::now();
    let bytes = tokio::fs::read(&path).await.map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let driver = state.store.get(&id)?.driver()?;
    let statements = split::split_statements(text, driver);
    drop(bytes);

    let database = database.filter(|d| !d.is_empty());
    let session = state.session(&id, database.as_deref()).await?;
    state.cancel.store(false, Ordering::SeqCst);

    let total = statements.len();
    let mut summary = FileSummary { total, executed: 0, failed: 0, cancelled: false, errors: vec![], elapsed_ms: 0 };
    let mut last_emit = Instant::now();
    for (i, sql) in statements.into_iter().enumerate() {
        if state.cancel.load(Ordering::SeqCst) {
            summary.cancelled = true;
            break;
        }
        let r = session.execute_all(vec![sql], 1).await;
        summary.executed += 1;
        if let Some(e) = r.into_iter().find_map(|r| r.error.map(|e| (r.sql, e))) {
            summary.failed += 1;
            if summary.errors.len() < 200 {
                let snippet: String = e.0.chars().take(400).collect();
                summary.errors.push(FileError { index: i + 1, sql: snippet, error: e.1 });
            }
            if !continue_on_error {
                break;
            }
        }
        if last_emit.elapsed() > Duration::from_millis(150) {
            last_emit = Instant::now();
            let _ = app.emit("sqlfile-progress", FileProgress { done: i + 1, total, failed: summary.failed });
        }
    }
    summary.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(summary)
}

#[tauri::command]
fn cancel_file(state: tauri::State<'_, AppState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn append_text_file(path: String, contents: String) -> DbResult<()> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    f.write_all(contents.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_text_file(path: String) -> DbResult<String> {
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_text_file(path: String, contents: String) -> DbResult<()> {
    std::fs::write(path, contents).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_config_dir()?;
            let store = ConfigStore::new(dir);
            let locks = app.path().app_local_data_dir()?.join("running");
            match single::claim(app.handle(), &locks, store.info().path.as_ref()) {
                single::Claim::First(lock) => app.manage(lock),
                single::Claim::Taken => std::process::exit(0),
            };
            let folder = store.info().portable_folder;
            app.manage(AppState {
                store,
                sessions: Mutex::new(HashMap::new()),
                connecting: Default::default(),
                connect_cancels: Default::default(),
                cancel: AtomicBool::new(false),
            });
            app.manage(window::Tracker::default());
            if let Some(w) = app.get_webview_window("main") {
                // Tells portable copies apart in the taskbar.
                if let Some(folder) = folder {
                    let _ = w.set_title(&format!("EverySQL - {folder}"));
                }
                window::restore(&w);
            }
            Ok(())
        })
        .on_window_event(window::on_event)
        .invoke_handler(tauri::generate_handler![
            list_connections,
            save_connection,
            delete_connection,
            test_connection,
            disconnect,
            cancel_connect,
            close_database_sessions,
            execute,
            read_text_file,
            write_text_file,
            append_text_file,
            store_info,
            show_data_file,
            install_kind,
            open_release_link,
            get_settings,
            save_settings,
            export_connections,
            import_connections,
            set_folder,
            rename_folder,
            list_folders,
            create_folder,
            delete_folder,
            execute_file,
            cancel_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running EverySQL");
}
