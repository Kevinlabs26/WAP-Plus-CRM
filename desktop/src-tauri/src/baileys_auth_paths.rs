//! Auth directory preparation, encrypted sync key management, and sidecar binary discovery.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager};

/// Read or initialize the per-account 32-byte DPAPI/Keychain sync cache key.
pub fn sync_cache_key(auth_dir: &Path) -> Result<String, String> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        use ring::rand::SecureRandom;
        let name = auth_dir
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or("同步缓存账号无效")?;
        let key_path = auth_dir.with_file_name(format!("{name}-sync-key.dpapi"));
        let key_bytes = match std::fs::read(&key_path) {
            Ok(protected) => crate::commands::unprotect_secrets(&protected)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Never silently generate a new key when encrypted backlog or auth data already exists.
                let cache_dir = auth_dir.with_file_name(format!("{name}-sync-events"));
                let has_encrypted_auth = std::fs::read(auth_dir.join("creds.json"))
                    .is_ok_and(|bytes| bytes.starts_with(b"WAP-AUTH-1\0"));
                if cache_dir.exists() || has_encrypted_auth {
                    return Err("同步或会话加密密钥缺失，已保留原数据，拒绝生成新密钥".into());
                }
                let mut generated = [0u8; 32];
                ring::rand::SystemRandom::new()
                    .fill(&mut generated)
                    .map_err(|_| "无法生成同步加密密钥")?;
                let protected = crate::commands::protect_secrets(&generated)?;
                match std::fs::OpenOptions::new().write(true).create_new(true).open(&key_path) {
                    Ok(mut file) => file
                        .write_all(&protected)
                        .and_then(|_| file.sync_all())
                        .map_err(|e| format!("同步密钥保存失败：{e}"))?,
                    Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                        return sync_cache_key(auth_dir);
                    }
                    Err(err) => return Err(format!("同步密钥保存失败：{err}")),
                }
                generated.to_vec()
            }
            Err(error) => return Err(format!("无法读取同步加密密钥：{error}")),
        };
        if key_bytes.len() != 32 {
            return Err("同步加密密钥无效".into());
        }
        return Ok(key_bytes.iter().map(|byte| format!("{byte:02x}")).collect());
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = auth_dir;
        Err("安全同步缓存需要 Windows DPAPI".into())
    }
}

/// Resolve the bundled sidecar binary or development Node entrypoint.
pub fn resolve_baileys_bin() -> Result<(Command, String), String> {
    let dev_script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../baileys-bridge/index.mjs");
    #[cfg(debug_assertions)]
    if dev_script.is_file() {
        return Ok((build_node_command(&dev_script), format!("node {}", dev_script.display())));
    }

    if let Some(exe_dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())) {
        if let Some(found) = find_bundled_sidecar(&exe_dir) {
            return Ok(found);
        }
    }

    let fallbacks = [
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug/wap-plus-baileys.exe"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("binaries/wap-plus-baileys-x86_64-pc-windows-msvc.exe"),
        dev_script,
    ];
    for path in fallbacks {
        if !path.is_file() {
            continue;
        }
        if path.extension().and_then(|ext| ext.to_str()) == Some("mjs") {
            return Ok((build_node_command(&path), format!("node {}", path.display())));
        }
        let label = path.display().to_string();
        return Ok((Command::new(path), label));
    }
    Err("找不到 Baileys 后端（wap-plus-baileys.exe 或 baileys-bridge/index.mjs）。请用 npm run tauri dev，并确保已构建 sidecar。".into())
}

fn build_node_command(script_path: &Path) -> Command {
    let mut command = Command::new("node");
    command.arg(script_path);
    if let Some(parent_dir) = script_path.parent() {
        command.current_dir(parent_dir);
    }
    command
}

fn find_bundled_sidecar(exe_dir: &Path) -> Option<(Command, String)> {
    #[cfg(target_os = "macos")]
    {
        let path = exe_dir.join("wap-plus-baileys");
        if path.is_file() {
            let label = path.display().to_string();
            return Some((Command::new(path), label));
        }
    }
    #[cfg(windows)]
    if let Ok(entries) = std::fs::read_dir(exe_dir) {
        let mut matches: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_file()
                    && path.extension().and_then(|ext| ext.to_str()) == Some("exe")
                    && path.file_stem().and_then(|s| s.to_str()).is_some_and(|stem| {
                        stem == "wap-plus-baileys" || stem.starts_with("wap-plus-baileys-")
                    })
            })
            .collect();
        if !matches.is_empty() {
            matches.sort();
            let chosen = matches.swap_remove(0);
            let label = chosen.display().to_string();
            return Some((Command::new(chosen), label));
        }
    }
    let _ = exe_dir;
    None
}

/// Select the bundled FFmpeg sidecar when present, falling back to dev binaries in debug builds.
pub(crate) fn select_ffmpeg_path(bundled: PathBuf, dev_path: PathBuf) -> PathBuf {
    if bundled.is_file() {
        return bundled;
    }
    if cfg!(debug_assertions) && dev_path.is_file() {
        return dev_path;
    }
    bundled
}

/// Attach platform FFmpeg sidecar path to a Baileys child process command.
pub fn configure_ffmpeg_env(command: &mut Command) -> Result<(), String> {
    #[cfg(windows)]
    {
        let bundled = std::env::current_exe().map_err(|e| e.to_string())?.with_file_name("ffmpeg.exe");
        let dev_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries/ffmpeg-x86_64-pc-windows-msvc.exe");
        command.env("WAP_FFMPEG_PATH", select_ffmpeg_path(bundled, dev_path));
    }
    #[cfg(target_os = "macos")]
    {
        let bundled = std::env::current_exe().map_err(|e| e.to_string())?.with_file_name("ffmpeg");
        let binary_name = if cfg!(target_arch = "aarch64") {
            "ffmpeg-aarch64-apple-darwin"
        } else {
            "ffmpeg-x86_64-apple-darwin"
        };
        let dev_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries").join(binary_name);
        command.env("WAP_FFMPEG_PATH", select_ffmpeg_path(bundled, dev_path));
    }
    let _ = command;
    Ok(())
}

/// Create per-account auth dir, migrate legacy default credentials if needed, and return `(auth_dir, sync_key_hex)`.
pub fn prepare_account_auth_dir(app: &AppHandle, account_id: &str) -> Result<(PathBuf, String), String> {
    let key = crate::account_id::validate_account_id(account_id)?;
    let auth_root = app.path().app_data_dir().map_err(|e| e.to_string())?.join("baileys-auth");
    let auth_dir = auth_root.join(&key);
    std::fs::create_dir_all(&auth_dir).map_err(|e| format!("无法创建 Baileys 会话目录：{e}"))?;

    if key == "wa-default" {
        migrate_legacy_default_auth(&auth_root, &auth_dir);
    }
    let sync_key = sync_cache_key(&auth_dir)?;
    Ok((auth_dir, sync_key))
}

fn migrate_legacy_default_auth(auth_root: &Path, auth_dir: &Path) {
    let is_empty = std::fs::read_dir(auth_dir).map(|mut it| it.next().is_none()).unwrap_or(true);
    if !is_empty || !auth_root.is_dir() {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(auth_root) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let lossy_name = file_name.to_string_lossy();
            if lossy_name.ends_with("-sync-key.dpapi")
                || lossy_name.ends_with("-sync-events")
                || (lossy_name.starts_with("wa-") && entry.path().is_dir())
            {
                continue;
            }
            let destination = auth_dir.join(&file_name);
            if !destination.exists() {
                let _ = std::fs::rename(entry.path(), &destination)
                    .or_else(|_| std::fs::copy(entry.path(), &destination).map(|_| ()));
            }
        }
    }
}

/// Remove only the target account's auth directory while protecting sibling directories and CRM data.
pub fn remove_account_auth(auth_root: &Path, account_id: &str) -> Result<(), String> {
    let key = crate::account_id::validate_account_id(account_id)?;
    let target = auth_root.join(&key);
    if target.exists() {
        let root = auth_root.canonicalize().map_err(|e| e.to_string())?;
        let resolved = target.canonicalize().map_err(|e| e.to_string())?;
        if resolved != root.join(&key) {
            return Err("会话目录不在指定账号目录内，拒绝清理".into());
        }
        std::fs::remove_dir_all(resolved).map_err(|e| format!("无法清理账号会话：{e}"))?;
    }
    // Mark explicit reset so legacy root creds.json is never re-imported into wa-default.
    if key == "wa-default" && auth_root.join("creds.json").is_file() {
        std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        std::fs::write(target.join(".explicit-reset"), "").map_err(|e| e.to_string())?;
    }
    Ok(())
}
