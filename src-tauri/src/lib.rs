mod config;
mod db;
mod split;

use config::ConfigStore;
use db::{ConnectionConfig, DbResult, QueryResult, Session};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::Manager;
use tokio::sync::Mutex;

struct AppState {
    store: ConfigStore,
    /// Open sessions keyed by "connection id \u{1} database".
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

fn session_key(id: &str, database: Option<&str>) -> String {
    format!("{id}\u{1}{}", database.unwrap_or(""))
}

impl AppState {
    async fn session(&self, id: &str, database: Option<&str>) -> DbResult<Arc<Session>> {
        let key = session_key(id, database);
        let mut sessions = self.sessions.lock().await;
        if let Some(s) = sessions.get(&key) {
            if !s.is_closed() {
                return Ok(s.clone());
            }
        }
        let cfg = self.store.get(id)?;
        let session = Arc::new(Session::connect(&cfg, database).await?);
        sessions.insert(key, session.clone());
        Ok(session)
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

async fn drop_sessions(state: &AppState, id: &str) {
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
            app.manage(AppState {
                store: ConfigStore::new(dir),
                sessions: Mutex::new(HashMap::new()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_connections,
            save_connection,
            delete_connection,
            test_connection,
            disconnect,
            execute,
            read_text_file,
            write_text_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running EverySQL");
}
