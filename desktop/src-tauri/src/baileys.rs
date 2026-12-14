//! Baileys sidecar manager: single shared multi-session pool process isolated by accountId.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::process::Child;
use std::sync::{Condvar, Mutex};
use tauri::AppHandle;

use crate::baileys_auth_paths::{prepare_account_auth_dir, remove_account_auth};
use crate::baileys_pool_client::{
    ensure_pool_session, fetch_pool_health, spawn_pool_process, stop_pool_session,
};

pub struct BaileysState {
    registry: Mutex<BaileysRegistry>,
    ready: Condvar,
}

impl Default for BaileysState {
    fn default() -> Self {
        Self {
            registry: Mutex::new(BaileysRegistry::default()),
            ready: Condvar::new(),
        }
    }
}

#[derive(Default)]
struct BaileysRegistry {
    pool: Option<PoolProcess>,
    active_sessions: HashMap<String, BaileysRuntime>,
    starting_pool: bool,
    starting_accounts: HashSet<String>,
    update_started: bool,
}

struct PoolProcess {
    child: Child,
    port: u16,
    token: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaileysRuntime {
    pub base_url: String,
    pub token: String,
    pub account_id: String,
}

impl BaileysState {
    fn ensure_pool_running(&self, app: &AppHandle) -> Result<(u16, String), String> {
        {
            let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
            loop {
                if guard.update_started {
                    return Err("Baileys 已停止，正在安装应用更新".into());
                }
                if let Some(pool) = guard.pool.as_mut() {
                    if pool.child.try_wait().map_err(|e| e.to_string())?.is_none() {
                        return Ok((pool.port, pool.token.clone()));
                    }
                    let _ = pool.child.kill();
                    guard.pool = None;
                    guard.active_sessions.clear();
                }
                if !guard.starting_pool {
                    guard.starting_pool = true;
                    break;
                }
                guard = self.ready.wait(guard).map_err(|e| e.to_string())?;
            }
        }

        let spawned = spawn_pool_process(app);
        let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
        guard.starting_pool = false;
        let outcome = match spawned {
            Ok((mut child, _port, _token)) if guard.update_started => {
                let _ = child.kill();
                let _ = child.wait();
                Err("Baileys 已停止，正在安装应用更新".into())
            }
            Ok((child, port, token)) => {
                guard.pool = Some(PoolProcess { child, port, token: token.clone() });
                guard.active_sessions.clear();
                Ok((port, token))
            }
            Err(error) => Err(error),
        };
        self.ready.notify_all();
        outcome
    }

    pub fn runtime_for(&self, app: &AppHandle, account_id: &str) -> Result<BaileysRuntime, String> {
        let key = crate::account_id::validate_account_id(account_id)?;
        let (pool_port, pool_token) = self.ensure_pool_running(app)?;
        let expected_base_url = format!("http://127.0.0.1:{pool_port}");

        {
            let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
            loop {
                if guard.update_started {
                    return Err("Baileys 已停止，正在安装应用更新".into());
                }
                if let Some(existing) = guard.active_sessions.get(&key) {
                    if existing.base_url == expected_base_url && existing.token == pool_token {
                        return Ok(existing.clone());
                    }
                }
                if guard.starting_accounts.insert(key.clone()) {
                    break;
                }
                guard = self.ready.wait(guard).map_err(|e| e.to_string())?;
            }
        }

        let ensure_outcome = prepare_account_auth_dir(app, &key).and_then(|(auth_dir, sync_key)| {
            ensure_pool_session(&expected_base_url, &pool_token, &key, &auth_dir, &sync_key)
        });

        let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
        guard.starting_accounts.remove(&key);
        let runtime_result = match ensure_outcome {
            Ok(()) if guard.update_started => Err("Baileys 已停止，正在安装应用更新".into()),
            Ok(()) => {
                let runtime = BaileysRuntime {
                    base_url: expected_base_url,
                    token: pool_token,
                    account_id: key.clone(),
                };
                guard.active_sessions.insert(key, runtime.clone());
                Ok(runtime)
            }
            Err(error) => Err(error),
        };
        self.ready.notify_all();
        runtime_result
    }

    pub fn stop_account(&self, account_id: &str) -> Result<(), String> {
        let key = crate::account_id::validate_account_id(account_id)?;
        let pool_target = {
            let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
            while guard.starting_accounts.contains(&key) {
                guard = self.ready.wait(guard).map_err(|e| e.to_string())?;
            }
            guard.active_sessions.remove(&key);
            guard
                .pool
                .as_ref()
                .map(|pool| (format!("http://127.0.0.1:{}", pool.port), pool.token.clone()))
        };
        if let Some((base_url, token)) = pool_target {
            let _ = stop_pool_session(&base_url, &token, &key);
        }
        Ok(())
    }

    pub fn reset_account(&self, auth_root: &std::path::Path, account_id: &str) -> Result<(), String> {
        let key = crate::account_id::validate_account_id(account_id)?;
        let pool_target = {
            let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
            while guard.starting_accounts.contains(&key) {
                guard = self.ready.wait(guard).map_err(|e| e.to_string())?;
            }
            if guard.update_started {
                return Err("Baileys 已停止，正在安装应用更新".into());
            }
            guard.starting_accounts.insert(key.clone());
            guard.active_sessions.remove(&key);
            guard
                .pool
                .as_ref()
                .map(|pool| (format!("http://127.0.0.1:{}", pool.port), pool.token.clone()))
        };

        if let Some((base_url, token)) = pool_target {
            let _ = stop_pool_session(&base_url, &token, &key);
        }
        let remove_outcome = remove_account_auth(auth_root, &key);
        let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
        guard.starting_accounts.remove(&key);
        self.ready.notify_all();
        remove_outcome
    }

    pub fn stop_all(&self) -> Result<(), String> {
        let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
        guard.update_started = true;
        while guard.starting_pool || !guard.starting_accounts.is_empty() {
            guard = self.ready.wait(guard).map_err(|e| e.to_string())?;
        }
        guard.active_sessions.clear();
        if let Some(mut pool) = guard.pool.take() {
            let _ = pool.child.kill();
            let _ = pool.child.wait();
        }
        Ok(())
    }

    pub fn cancel_update(&self) -> Result<(), String> {
        let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
        guard.update_started = false;
        self.ready.notify_all();
        Ok(())
    }

    pub fn pool_health(&self) -> Result<serde_json::Value, String> {
        let live_pool = {
            let mut guard = self.registry.lock().map_err(|e| e.to_string())?;
            let exited = guard
                .pool
                .as_mut()
                .and_then(|pool| pool.child.try_wait().ok().flatten())
                .is_some();
            if exited {
                guard.pool = None;
                guard.active_sessions.clear();
            }
            guard.pool.as_ref().map(|pool| {
                let sessions: Vec<String> = guard.active_sessions.keys().cloned().collect();
                (pool.port, pool.token.clone(), sessions)
            })
        };
        let Some((port, token, active_sessions)) = live_pool else {
            return Ok(serde_json::json!({
                "running": false,
                "mode": "multi-session",
                "activeSessions": [],
            }));
        };
        let base_url = format!("http://127.0.0.1:{port}");
        let health = fetch_pool_health(&base_url, &token)?;
        Ok(serde_json::json!({
            "running": true,
            "mode": "multi-session",
            "port": port,
            "activeSessions": active_sessions,
            "health": health,
        }))
    }
}

impl Drop for BaileysState {
    fn drop(&mut self) {
        if let Ok(registry) = self.registry.get_mut() {
            if let Some(pool) = registry.pool.as_mut() {
                let _ = pool.child.kill();
                let _ = pool.child.wait();
            }
        }
    }
}

#[cfg(test)]
#[path = "baileys_tests.rs"]
mod tests;
