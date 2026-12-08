//! Unit tests for Baileys encrypted cache keys, isolated resets, and multi-session pool stop isolation.

use super::*;
use crate::baileys_auth_paths::sync_cache_key;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};

#[cfg(windows)]
#[test]
fn sync_keys_survive_auth_reset_and_missing_keys_never_replace_encrypted_cache_keys() {
    let root = std::env::temp_dir().join(format!("wap-sync-key-test-{}", uuid::Uuid::new_v4()));
    let auth = root.join("wa-test");
    std::fs::create_dir_all(&auth).unwrap();
    let first = sync_cache_key(&auth).unwrap();
    assert_eq!(first.len(), 64);
    assert_eq!(sync_cache_key(&auth).unwrap(), first);
    std::fs::remove_dir(&auth).unwrap();
    assert_eq!(sync_cache_key(&auth).unwrap(), first);
    std::fs::create_dir(root.join("wa-test-sync-events")).unwrap();
    std::fs::remove_file(root.join("wa-test-sync-key.dpapi")).unwrap();
    assert!(sync_cache_key(&auth).is_err());
    assert!(!root.join("wa-test-sync-key.dpapi").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn resets_only_the_requested_auth_directory_and_preserves_crm() {
    let root = std::env::temp_dir().join(format!("wap-session-reset-{}", uuid::Uuid::new_v4()));
    let auth = root.join("baileys-auth");
    std::fs::create_dir_all(auth.join("wa-a")).unwrap();
    std::fs::create_dir_all(auth.join("wa-b")).unwrap();
    std::fs::write(auth.join("wa-a/creds.json"), "old-a").unwrap();
    std::fs::write(auth.join("wa-b/creds.json"), "keep-b").unwrap();
    std::fs::write(root.join("wap-plus.db"), "keep history").unwrap();
    let state = BaileysState::default();
    assert!(state.reset_account(&auth, "../wa-a").is_err());
    assert!(auth.join("wa-a/creds.json").exists());
    state.reset_account(&auth, "wa-a").unwrap();
    assert!(!auth.join("wa-a").exists());
    assert_eq!(std::fs::read_to_string(auth.join("wa-b/creds.json")).unwrap(), "keep-b");
    assert_eq!(std::fs::read_to_string(root.join("wap-plus.db")).unwrap(), "keep history");
    state.reset_account(&auth, "wa-a").unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn resetting_default_does_not_restore_legacy_credentials() {
    let root = std::env::temp_dir().join(format!("wap-session-legacy-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("creds.json"), "old default account").unwrap();
    remove_account_auth(&root, "wa-default").unwrap();
    assert!(!root.join("wa-default/creds.json").exists());
    assert!(std::fs::read_dir(root.join("wa-default")).unwrap().next().is_some());
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn pool_reset_stops_only_target_session_and_keeps_pool_alive() {
    use std::os::windows::process::CommandExt;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let captured_handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 2048];
        let bytes = stream.read(&mut buf).unwrap();
        let raw_req = String::from_utf8_lossy(&buf[..bytes]).to_string();
        let _ = stream.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
        );
        raw_req
    });

    let root = std::env::temp_dir().join(format!("wap-pool-reset-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("wa-a")).unwrap();
    std::fs::create_dir_all(root.join("wa-b")).unwrap();
    let child = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 60"])
        .creation_flags(0x0800_0000)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let state = BaileysState::default();
    {
        let mut guard = state.registry.lock().unwrap();
        guard.pool = Some(PoolProcess { child, port, token: "pool-tok".into() });
        guard.active_sessions.insert("wa-a".into(), BaileysRuntime {
            account_id: "wa-a".into(),
            base_url: format!("http://127.0.0.1:{port}"),
            token: "pool-tok".into(),
        });
        guard.active_sessions.insert("wa-b".into(), BaileysRuntime {
            account_id: "wa-b".into(),
            base_url: format!("http://127.0.0.1:{port}"),
            token: "pool-tok".into(),
        });
    }

    state.reset_account(&root, "wa-a").unwrap();
    let raw_req = captured_handle.join().unwrap();
    assert!(raw_req.contains("POST /_host/sessions/stop"));
    assert!(raw_req.contains("\"accountId\":\"wa-a\""));

    let mut guard = state.registry.lock().unwrap();
    assert!(!guard.active_sessions.contains_key("wa-a"));
    assert!(guard.active_sessions.contains_key("wa-b"));
    assert!(guard.pool.as_mut().unwrap().child.try_wait().unwrap().is_none());
    assert!(!root.join("wa-a").exists());
    assert!(root.join("wa-b").exists());
    drop(guard);
    drop(state);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn pool_health_reports_idle_when_unstarted_and_reads_live_metrics() {
    let idle = BaileysState::default().pool_health().unwrap();
    assert_eq!(idle["running"], false);
    assert_eq!(idle["mode"], "multi-session");

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let bytes = stream.read(&mut buf).unwrap();
            let raw_req = String::from_utf8_lossy(&buf[..bytes]).to_string();
            let body = r#"{"ok":true,"mode":"multi-session","sessionCount":2,"sessions":["wa-a","wa-b"]}"#;
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
            raw_req
        });

        let child = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 60"])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let state = BaileysState::default();
        {
            let mut guard = state.registry.lock().unwrap();
            guard.pool = Some(PoolProcess { child, port, token: "pool-tok".into() });
            for id in ["wa-a", "wa-b"] {
                guard.active_sessions.insert(id.into(), BaileysRuntime {
                    account_id: id.into(),
                    base_url: format!("http://127.0.0.1:{port}"),
                    token: "pool-tok".into(),
                });
            }
        }

        let live = state.pool_health().unwrap();
        let raw_req = server_thread.join().unwrap();
        assert!(raw_req.contains("GET /_host/health"));
        assert_eq!(live["running"], true);
        assert_eq!(live["health"]["sessionCount"], 2);
        let active = live["activeSessions"].as_array().unwrap();
        assert!(active.iter().any(|v| v == "wa-a") && active.iter().any(|v| v == "wa-b"));
    }
}

#[test]
fn select_ffmpeg_path_prefers_existing_bundled_binary_and_falls_back_in_debug() {
    let root = std::env::temp_dir().join(format!("wap-ffmpeg-path-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let bundled = root.join("ffmpeg");
    let dev = root.join("dev-ffmpeg");
    std::fs::write(&dev, b"dev").unwrap();

    // When only dev binary exists, debug builds fall back to it; release builds keep bundled.
    let expected_fallback = if cfg!(debug_assertions) { &dev } else { &bundled };
    assert_eq!(crate::baileys_auth_paths::select_ffmpeg_path(bundled.clone(), dev.clone()), *expected_fallback);

    // When bundled binary exists alongside the executable (e.g. macOS debug DMG bundle), prefer it.
    std::fs::write(&bundled, b"bundled").unwrap();
    assert_eq!(crate::baileys_auth_paths::select_ffmpeg_path(bundled.clone(), dev), bundled);
    std::fs::remove_dir_all(root).unwrap();
}
