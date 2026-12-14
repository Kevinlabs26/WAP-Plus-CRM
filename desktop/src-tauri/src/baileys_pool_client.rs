//! Loopback HTTP control client and process launcher for the shared Baileys sidecar pool.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Stdio};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager};

use crate::baileys_auth_paths::{configure_ffmpeg_env, resolve_baileys_bin};

const MAX_POOL_LOG_BYTES: u64 = 5 * 1024 * 1024;
const MAX_POOL_RESPONSE_BYTES: u64 = 1024 * 1024;

/// Spawn the single shared Baileys pool sidecar process and wait until `/_host/health` responds HTTP 200.
pub fn spawn_pool_process(app: &AppHandle) -> Result<(Child, u16, String), String> {
    let port = TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map_err(|e| format!("无法分配 Baileys 端口：{e}"))?
        .port();
    let token = uuid::Uuid::new_v4().to_string();
    let (mut command, bin_label) = resolve_baileys_bin()?;
    configure_ffmpeg_env(&mut command)?;
    attach_pool_log_streams(app, &mut command)?;

    let auth_root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("baileys-auth");
    std::fs::create_dir_all(&auth_root).map_err(|e| format!("无法创建 Baileys 会话根目录：{e}"))?;

    command
        .env("WAP_BAILEYS_POOL_MODE", "1")
        .env("WAP_BAILEYS_PORT", port.to_string())
        .env("WAP_BAILEYS_TOKEN", &token)
        .env("WAP_BAILEYS_AUTH_ROOT", &auth_root)
        .env("WAP_PARENT_PID", std::process::id().to_string())
        .env("WAP_SYNC_DEBUG", std::env::var("WAP_SYNC_DEBUG").unwrap_or_else(|_| "0".into()))
        .env("WAP_BAILEYS_LOG", std::env::var("WAP_BAILEYS_LOG").unwrap_or_else(|_| "warn".into()))
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }

    tracing::info!(%bin_label, port, "starting shared baileys multi-session pool");
    let mut child = command.spawn().map_err(|e| format!("启动 Baileys 失败（{bin_label}）：{e}"))?;
    wait_pool_health(port, &token, &mut child)?;
    Ok((child, port, token))
}

fn attach_pool_log_streams(app: &AppHandle, command: &mut std::process::Command) -> Result<(), String> {
    let log_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("baileys-bridge-pool.log");
    if std::fs::metadata(&log_path).map(|m| m.len() > MAX_POOL_LOG_BYTES).unwrap_or(false) {
        let _ = std::fs::File::create(&log_path);
    }
    if let Ok(log_file) = std::fs::OpenOptions::new().create(true).append(true).open(&log_path) {
        let stderr_clone = log_file.try_clone().ok();
        command.stdout(Stdio::from(log_file));
        if let Some(err_handle) = stderr_clone {
            command.stderr(Stdio::from(err_handle));
        } else {
            command.stderr(Stdio::null());
        }
    } else {
        command.stdout(Stdio::null()).stderr(Stdio::null());
    }
    Ok(())
}

/// Poll `GET /_host/health` until the pool HTTP server answers 200 or the process exits / times out.
pub fn wait_pool_health(port: u16, token: &str, child: &mut Child) -> Result<(), String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let mut last_diagnostic = "等待 Baileys HTTP 启动…".to_string();
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().map_err(|e| format!("{e}"))?;

    while std::time::Instant::now() < deadline {
        if let Ok(Some(exit_status)) = child.try_wait() {
            return Err(format!("Baileys 进程已退出（{exit_status}）。请检查本机 Node/sidecar，或重新 npm run tauri dev。"));
        }
        match TcpStream::connect_timeout(&addr, Duration::from_millis(400)) {
            Ok(mut stream) => {
                let raw_req = format!(
                    "GET /_host/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Wap-Token: {token}\r\nConnection: close\r\n\r\n"
                );
                if stream.write_all(raw_req.as_bytes()).is_ok() {
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
                    let mut buf = vec![0u8; 2048];
                    if let Ok(bytes_read) = stream.read(&mut buf) {
                        let response_text = String::from_utf8_lossy(&buf[..bytes_read]);
                        if response_text.starts_with("HTTP/1.1 200") || response_text.starts_with("HTTP/1.0 200") {
                            return Ok(());
                        }
                        last_diagnostic = format!(
                            "HTTP 已响应但未就绪：{}",
                            response_text.chars().take(120).collect::<String>()
                        );
                    }
                }
            }
            Err(err) => {
                last_diagnostic = format!("连接 127.0.0.1:{port}：{err}");
            }
        }
        thread::sleep(Duration::from_millis(250));
    }

    let _ = child.kill();
    Err(format!("Baileys 启动超时（20s）。{last_diagnostic}"))
}

/// Send an authenticated loopback HTTP POST JSON control request to the shared pool process.
pub fn post_pool_json(base_url: &str, token: &str, path: &str, body_json: &str) -> Result<String, String> {
    let host_port = base_url
        .strip_prefix("http://")
        .or_else(|| base_url.strip_prefix("https://"))
        .unwrap_or(base_url)
        .trim_end_matches('/');
    let addr: SocketAddr = host_port
        .parse()
        .map_err(|e| format!("无效 Baileys 地址（{host_port}）：{e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("连接 Baileys 控制端口失败：{e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nX-Wap-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_json}",
        body_json.len()
    );
    stream.write_all(request.as_bytes()).map_err(|e| format!("写入 Baileys 请求失败：{e}"))?;

    read_bounded_pool_response(&mut stream)
}

fn read_bounded_pool_response(stream: &mut TcpStream) -> Result<String, String> {
    let mut raw_bytes = Vec::new();
    stream
        .take(MAX_POOL_RESPONSE_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| format!("读取 Baileys 响应失败：{e}"))?;
    if raw_bytes.len() as u64 > MAX_POOL_RESPONSE_BYTES {
        return Err("Baileys 控制响应超过大小上限".into());
    }
    parse_http_response(&String::from_utf8_lossy(&raw_bytes))
}

fn parse_http_response(raw_response: &str) -> Result<String, String> {
    let (head, body) = raw_response
        .split_once("\r\n\r\n")
        .or_else(|| raw_response.split_once("\n\n"))
        .unwrap_or((raw_response, ""));
    let status_line = head.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(500);
    if (200..300).contains(&status_code) {
        return Ok(body.to_string());
    }
    Err(format!("Baileys 控制请求返回 HTTP {status_code}：{body}"))
}

/// Send an authenticated loopback HTTP GET request to the shared pool process.
pub fn get_pool_json(base_url: &str, token: &str, path: &str) -> Result<String, String> {
    let host_port = base_url
        .strip_prefix("http://")
        .or_else(|| base_url.strip_prefix("https://"))
        .unwrap_or(base_url)
        .trim_end_matches('/');
    let addr: SocketAddr = host_port
        .parse()
        .map_err(|e| format!("无效 Baileys 地址（{host_port}）：{e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("连接 Baileys 控制端口失败：{e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host_port}\r\nX-Wap-Token: {token}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).map_err(|e| format!("写入 Baileys 请求失败：{e}"))?;

    read_bounded_pool_response(&mut stream)
}

/// Fetch parsed `/_host/health` metrics from the running multi-session pool process.
pub fn fetch_pool_health(base_url: &str, token: &str) -> Result<serde_json::Value, String> {
    let body = get_pool_json(base_url, token, "/_host/health")?;
    serde_json::from_str(&body).map_err(|e| format!("解析 Baileys 池状态失败：{e}"))
}

/// Register or reuse an account session inside the running pool process.
pub fn ensure_pool_session(
    base_url: &str,
    token: &str,
    account_id: &str,
    auth_dir: &Path,
    spool_key_hex: &str,
) -> Result<(), String> {
    let payload = serde_json::json!({
        "accountId": account_id,
        "authDir": auth_dir.to_string_lossy(),
        "spoolKeyHex": spool_key_hex,
    });
    post_pool_json(base_url, token, "/_host/sessions/ensure", &payload.to_string())?;
    Ok(())
}

/// Dispose only one account session inside the running pool process.
pub fn stop_pool_session(base_url: &str, token: &str, account_id: &str) -> Result<(), String> {
    let payload = serde_json::json!({ "accountId": account_id });
    post_pool_json(base_url, token, "/_host/sessions/stop", &payload.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_pool_control_responses() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_thread = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = stream.read(&mut req_buf);
            let oversized_body = "x".repeat(MAX_POOL_RESPONSE_BYTES as usize + 128);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                oversized_body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(oversized_body.as_bytes());
        });

        let base_url = format!("http://127.0.0.1:{port}");
        let err = get_pool_json(&base_url, "test-token", "/_host/health").unwrap_err();
        assert!(err.contains("超过大小上限"), "unexpected error: {err}");
        let _ = server_thread.join();
    }
}
