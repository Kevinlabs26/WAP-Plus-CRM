// Background Tokio stream manager for per-account Baileys SSE signal consumption.

mod account_pump;
pub mod commands;
pub mod cursor_store;
mod http_ops;
mod sse_client;
mod tracker;
pub mod types;

use crate::account_id::validate_account_id;
use crate::db::DbState;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use tauri::async_runtime::{spawn, JoinHandle};
use tauri::{AppHandle, Manager};
use tokio::sync::mpsc;

pub use types::{
    BaileysErrorPush, BaileysEventsPush, BaileysStatusPush, PumpCommand, StreamAccountSpec,
    EVENT_BAILEYS_ERROR, EVENT_BAILEYS_EVENTS, EVENT_BAILEYS_STATUS,
};

struct AccountTaskHandle {
    spec: StreamAccountSpec,
    control_tx: mpsc::UnboundedSender<PumpCommand>,
    join_handle: JoinHandle<()>,
}

#[derive(Default)]
pub struct BaileysStreamState {
    handles: Mutex<HashMap<String, AccountTaskHandle>>,
}

fn spec_requires_restart(previous: &StreamAccountSpec, next: &StreamAccountSpec) -> bool {
    previous.session_account_id != next.session_account_id
        || previous.expected_phone != next.expected_phone
        || previous.epoch != next.epoch
}

fn should_accept_ack(active_epoch: Option<u64>, incoming_epoch: u64) -> bool {
    active_epoch == Some(incoming_epoch)
}

fn abort_handle(handle: AccountTaskHandle) {
    let _ = handle.control_tx.send(PumpCommand::Stop);
    handle.join_handle.abort();
}

impl BaileysStreamState {
    pub fn configure(
        &self,
        app: &AppHandle,
        specs: Vec<StreamAccountSpec>,
        reattach: bool,
    ) -> Result<(), String> {
        let mut normalized = Vec::with_capacity(specs.len());
        let mut wanted_ids = HashSet::with_capacity(specs.len());
        for spec in specs {
            let account_id = validate_account_id(&spec.account_id)?;
            let session_account_id = validate_account_id(&spec.session_account_id)?;
            if wanted_ids.insert(account_id.clone()) {
                normalized.push(StreamAccountSpec {
                    account_id,
                    session_account_id,
                    ..spec
                });
            }
        }

        let mut guard = self.handles.lock().map_err(|err| err.to_string())?;
        let removed_ids: Vec<String> = guard
            .keys()
            .filter(|id| !wanted_ids.contains(*id))
            .cloned()
            .collect();
        for id in removed_ids {
            if let Some(handle) = guard.remove(&id) {
                abort_handle(handle);
            }
        }

        for spec in normalized {
            let restart_needed = guard
                .get(&spec.account_id)
                .map(|existing| spec_requires_restart(&existing.spec, &spec))
                .unwrap_or(true);
            if !restart_needed {
                if let Some(existing) = guard.get_mut(&spec.account_id) {
                    existing.spec.priority = spec.priority;
                    if reattach {
                        let _ = existing.control_tx.send(PumpCommand::Reattach);
                    }
                }
                continue;
            }
            if let Some(previous) = guard.remove(&spec.account_id) {
                abort_handle(previous);
            }
            let (control_tx, control_rx) = mpsc::unbounded_channel();
            let app_clone = app.clone();
            let spec_clone = spec.clone();
            let join_handle = spawn(async move {
                account_pump::run_account_pump(app_clone, spec_clone, control_rx).await;
            });
            guard.insert(
                spec.account_id.clone(),
                AccountTaskHandle {
                    spec,
                    control_tx,
                    join_handle,
                },
            );
        }
        Ok(())
    }

    pub fn acknowledge(
        &self,
        app: &AppHandle,
        account_id: &str,
        epoch: u64,
        cursor: u64,
    ) -> Result<u64, String> {
        let valid_id = validate_account_id(account_id)?;
        let active_epoch = {
            let guard = self.handles.lock().map_err(|err| err.to_string())?;
            guard.get(&valid_id).map(|handle| handle.spec.epoch)
        };
        let db = app.state::<DbState>();
        let stored = {
            let conn = db.0.lock().map_err(|err| err.to_string())?;
            if !should_accept_ack(active_epoch, epoch) {
                return cursor_store::load_cursor(&conn, &valid_id);
            }
            cursor_store::advance_cursor(&conn, &valid_id, cursor)?
        };
        let guard = self.handles.lock().map_err(|err| err.to_string())?;
        if let Some(handle) = guard.get(&valid_id) {
            if handle.spec.epoch == epoch {
                let _ = handle.control_tx.send(PumpCommand::Ack {
                    epoch,
                    cursor: stored,
                });
            }
        }
        Ok(stored)
    }

    pub fn refresh(&self, account_id: Option<&str>) -> Result<(), String> {
        let guard = self.handles.lock().map_err(|err| err.to_string())?;
        if let Some(raw_id) = account_id {
            let valid_id = validate_account_id(raw_id)?;
            if let Some(handle) = guard.get(&valid_id) {
                let _ = handle.control_tx.send(PumpCommand::Refresh);
            }
            return Ok(());
        }
        for handle in guard.values() {
            let _ = handle.control_tx.send(PumpCommand::Refresh);
        }
        Ok(())
    }

    pub fn reset_account_cursor(
        &self,
        app: &AppHandle,
        account_id: &str,
        epoch: u64,
    ) -> Result<(), String> {
        let valid_id = validate_account_id(account_id)?;
        {
            let db = app.state::<DbState>();
            let conn = db.0.lock().map_err(|err| err.to_string())?;
            cursor_store::reset_cursor(&conn, &valid_id)?;
        }
        let guard = self.handles.lock().map_err(|err| err.to_string())?;
        if let Some(handle) = guard.get(&valid_id) {
            let _ = handle.control_tx.send(PumpCommand::ResetCursor { epoch });
        }
        Ok(())
    }

    pub fn stop_session(&self, session_account_id: &str) {
        if let Ok(mut guard) = self.handles.lock() {
            let matching_keys: Vec<String> = guard
                .iter()
                .filter(|(_, handle)| {
                    handle.spec.session_account_id == session_account_id
                        || handle.spec.account_id == session_account_id
                })
                .map(|(key, _)| key.clone())
                .collect();
            for key in matching_keys {
                if let Some(handle) = guard.remove(&key) {
                    abort_handle(handle);
                }
            }
        }
    }

    pub fn stop_all(&self) {
        if let Ok(mut guard) = self.handles.lock() {
            for (_, handle) in guard.drain() {
                abort_handle(handle);
            }
        }
    }
}

impl Drop for BaileysStreamState {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.handles.lock() {
            for (_, handle) in guard.drain() {
                abort_handle(handle);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_spec(account_id: &str, epoch: u64) -> StreamAccountSpec {
        StreamAccountSpec {
            account_id: account_id.into(),
            session_account_id: account_id.into(),
            expected_phone: Some("+12025550100".into()),
            epoch,
            priority: false,
            legacy_cursor: None,
        }
    }

    #[test]
    fn detects_when_spec_change_requires_pump_restart() {
        let base = sample_spec("wa-a", 1);
        let priority_only = StreamAccountSpec {
            priority: true,
            ..base.clone()
        };
        assert!(!spec_requires_restart(&base, &priority_only));
        assert!(spec_requires_restart(&base, &sample_spec("wa-a", 2)));
        assert!(spec_requires_restart(
            &base,
            &StreamAccountSpec {
                expected_phone: Some("+12025550199".into()),
                ..base.clone()
            }
        ));
    }

    #[test]
    fn rejects_stale_epoch_ack() {
        assert!(should_accept_ack(Some(3), 3));
        assert!(!should_accept_ack(Some(3), 2));
        assert!(!should_accept_ack(None, 0));
    }
}
