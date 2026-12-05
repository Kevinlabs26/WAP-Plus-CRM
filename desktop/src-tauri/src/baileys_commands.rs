//! Tauri IPC command handlers for Baileys multi-session pool lifecycle and health metrics.

use tauri::{AppHandle, Manager};

use crate::baileys::{BaileysRuntime, BaileysState};

#[tauri::command]
pub fn baileys_runtime(
    app: AppHandle,
    state: tauri::State<'_, BaileysState>,
    account_id: Option<String>,
) -> Result<BaileysRuntime, String> {
    state.runtime_for(&app, &account_id.unwrap_or_else(|| "wa-default".into()))
}

#[tauri::command]
pub fn baileys_stop_account(
    app: AppHandle,
    state: tauri::State<'_, BaileysState>,
    account_id: String,
) -> Result<(), String> {
    if let Some(stream) = app.try_state::<crate::baileys_stream::BaileysStreamState>() {
        stream.stop_session(&account_id);
    }
    state.stop_account(&account_id)
}

#[tauri::command]
pub fn baileys_reset_account(
    app: AppHandle,
    state: tauri::State<'_, BaileysState>,
    account_id: String,
) -> Result<(), String> {
    if let Some(stream) = app.try_state::<crate::baileys_stream::BaileysStreamState>() {
        stream.stop_session(&account_id);
    }
    if let Some(db) = app.try_state::<crate::db::DbState>() {
        if let Ok(conn) = db.0.lock() {
            let _ = crate::baileys_stream::cursor_store::reset_cursor(&conn, &account_id);
        }
    }
    let auth_root = app.path().app_data_dir().map_err(|e| e.to_string())?.join("baileys-auth");
    state.reset_account(&auth_root, &account_id)
}

#[tauri::command]
pub fn baileys_stop_all(app: AppHandle, state: tauri::State<'_, BaileysState>) -> Result<(), String> {
    if let Some(stream) = app.try_state::<crate::baileys_stream::BaileysStreamState>() {
        stream.stop_all();
    }
    state.stop_all()
}

#[tauri::command]
pub fn baileys_cancel_update(state: tauri::State<'_, BaileysState>) -> Result<(), String> {
    state.cancel_update()
}

#[tauri::command]
pub fn baileys_pool_health(state: tauri::State<'_, BaileysState>) -> Result<serde_json::Value, String> {
    state.pool_health()
}
