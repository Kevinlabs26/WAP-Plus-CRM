// Tauri IPC commands for configuring and acknowledging the Baileys background stream.

use super::{BaileysStreamState, StreamAccountSpec};
use tauri::AppHandle;

#[tauri::command]
pub fn baileys_stream_configure(
    app: AppHandle,
    state: tauri::State<'_, BaileysStreamState>,
    accounts: Vec<StreamAccountSpec>,
    reattach: Option<bool>,
) -> Result<(), String> {
    state.configure(&app, accounts, reattach.unwrap_or(false))
}

#[tauri::command]
pub fn baileys_stream_ack(
    app: AppHandle,
    state: tauri::State<'_, BaileysStreamState>,
    account_id: String,
    epoch: u64,
    cursor: u64,
) -> Result<u64, String> {
    state.acknowledge(&app, &account_id, epoch, cursor)
}

#[tauri::command]
pub fn baileys_stream_refresh(
    state: tauri::State<'_, BaileysStreamState>,
    account_id: Option<String>,
) -> Result<(), String> {
    state.refresh(account_id.as_deref())
}

#[tauri::command]
pub fn baileys_stream_reset_cursor(
    app: AppHandle,
    state: tauri::State<'_, BaileysStreamState>,
    account_id: String,
    epoch: u64,
) -> Result<(), String> {
    state.reset_account_cursor(&app, &account_id, epoch)
}
