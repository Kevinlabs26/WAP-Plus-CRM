//! Tauri IPC command handlers for Baileys multi-session pool lifecycle and health metrics.

use tauri::{AppHandle, Manager};

use crate::baileys::{BaileysRuntime, BaileysState};

async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn baileys_runtime(
    app: AppHandle,
    account_id: Option<String>,
) -> Result<BaileysRuntime, String> {
    let key = account_id.unwrap_or_else(|| "wa-default".into());
    run_blocking(move || app.state::<BaileysState>().runtime_for(&app, &key)).await
}

#[tauri::command]
pub async fn baileys_stop_account(app: AppHandle, account_id: String) -> Result<(), String> {
    if let Some(stream) = app.try_state::<crate::baileys_stream::BaileysStreamState>() {
        stream.stop_session(&account_id);
    }
    run_blocking(move || app.state::<BaileysState>().stop_account(&account_id)).await
}

#[tauri::command]
pub async fn baileys_reset_account(app: AppHandle, account_id: String) -> Result<(), String> {
    if let Some(stream) = app.try_state::<crate::baileys_stream::BaileysStreamState>() {
        stream.stop_session(&account_id);
    }
    run_blocking(move || {
        if let Some(db) = app.try_state::<crate::db::DbState>() {
            if let Ok(conn) = db.0.lock() {
                let _ = crate::baileys_stream::cursor_store::reset_cursor(&conn, &account_id);
            }
        }
        let auth_root = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("baileys-auth");
        app.state::<BaileysState>().reset_account(&auth_root, &account_id)
    })
    .await
}

#[tauri::command]
pub async fn baileys_stop_all(app: AppHandle) -> Result<(), String> {
    if let Some(stream) = app.try_state::<crate::baileys_stream::BaileysStreamState>() {
        stream.stop_all();
    }
    run_blocking(move || app.state::<BaileysState>().stop_all()).await
}

#[tauri::command]
pub async fn baileys_cancel_update(app: AppHandle) -> Result<(), String> {
    run_blocking(move || app.state::<BaileysState>().cancel_update()).await
}

#[tauri::command]
pub async fn baileys_pool_health(app: AppHandle) -> Result<serde_json::Value, String> {
    run_blocking(move || app.state::<BaileysState>().pool_health()).await
}
