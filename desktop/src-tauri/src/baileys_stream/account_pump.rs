// Per-account Tokio SSE consumer loop with SQLite cursor persistence and backpressure.

use super::cursor_store;
use super::http_ops::{attach_auth_headers, emit_error, fetch_status_and_emit, pull_events_and_emit};
use super::tracker::PumpTracker;
use super::sse_client::{parse_stream_signal, SseParser, StreamSignal};
use super::{PumpCommand, StreamAccountSpec};
use crate::baileys::{BaileysRuntime, BaileysState};
use crate::db::DbState;
use futures_util::StreamExt;
use reqwest::Client;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::mpsc;

const SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const SAFETY_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);

async fn resolve_runtime_async(
    app: &AppHandle,
    session_account_id: &str,
) -> Result<BaileysRuntime, String> {
    let app_handle = app.clone();
    let session_id = session_account_id.to_string();
    tokio::task::spawn_blocking(move || {
        let baileys = app_handle.state::<BaileysState>();
        baileys.runtime_for(&app_handle, &session_id)
    })
    .await
    .map_err(|err| format!("baileys runtime task failed: {err}"))?
}

async fn handle_signal(
    app: &AppHandle,
    client: &Client,
    runtime: &BaileysRuntime,
    spec: &StreamAccountSpec,
    tracker: &mut PumpTracker,
    signal: StreamSignal,
) -> Result<(), String> {
    let (seq, live_seq, status_rev) = match signal {
        StreamSignal::Ready {
            seq,
            live_seq,
            status_rev,
            ..
        }
        | StreamSignal::Wake {
            seq,
            live_seq,
            status_rev,
        } => (seq, live_seq, status_rev),
        StreamSignal::Status {
            status_rev, seq, ..
        } => (seq, 0, status_rev),
    };
    tracker.known_seq = tracker.known_seq.max(seq);
    tracker.known_live_seq = tracker.known_live_seq.max(live_seq);
    let became_ready = if tracker.last_status_rev != Some(status_rev) {
        tracker.last_status_rev = Some(status_rev);
        fetch_status_and_emit(app, client, runtime, spec, tracker).await?
    } else {
        false
    };
    let needs_durable = !tracker.pending_ack && tracker.known_seq > tracker.delivered_cursor;
    let needs_live = tracker.known_live_seq > tracker.realtime_cursor;
    if became_ready || needs_durable || needs_live {
        pull_events_and_emit(app, client, runtime, spec, tracker, became_ready, false).await?;
    }
    Ok(())
}

async fn handle_control_command(
    app: &AppHandle,
    client: &Client,
    runtime: &BaileysRuntime,
    spec: &StreamAccountSpec,
    tracker: &mut PumpTracker,
    command: Option<PumpCommand>,
) -> Result<bool, String> {
    match command {
        Some(PumpCommand::Stop) | None => return Ok(true),
        Some(PumpCommand::Refresh) => {
            fetch_status_and_emit(app, client, runtime, spec, tracker).await?;
            pull_events_and_emit(app, client, runtime, spec, tracker, true, false).await?;
        }
        Some(PumpCommand::Reattach) => {
            tracker.reattach_frontend();
            fetch_status_and_emit(app, client, runtime, spec, tracker).await?;
            pull_events_and_emit(app, client, runtime, spec, tracker, true, false).await?;
        }
        Some(PumpCommand::ResetCursor { epoch }) => {
            if epoch == spec.epoch {
                tracker.reset();
                pull_events_and_emit(app, client, runtime, spec, tracker, true, false).await?;
            }
        }
        Some(PumpCommand::Ack { epoch, cursor }) => {
            if epoch == spec.epoch {
                tracker.acknowledged_cursor = tracker.acknowledged_cursor.max(cursor);
                if tracker.acknowledged_cursor >= tracker.delivered_cursor {
                    tracker.pending_ack = false;
                    tracker.pending_ack_since = None;
                }
                let needs_more_events = !tracker.pending_ack
                    && (tracker.known_seq > tracker.delivered_cursor || tracker.last_batch_full);
                let needs_spool_ack = !tracker.pending_ack
                    && tracker.acknowledged_cursor > tracker.last_spool_ack;
                if needs_more_events {
                    pull_events_and_emit(app, client, runtime, spec, tracker, false, false).await?;
                } else if needs_spool_ack {
                    pull_events_and_emit(app, client, runtime, spec, tracker, false, true).await?;
                }
            }
        }
    }
    Ok(false)
}

async fn stream_session(
    app: &AppHandle,
    client: &Client,
    runtime: &BaileysRuntime,
    spec: &StreamAccountSpec,
    tracker: &mut PumpTracker,
    control_rx: &mut mpsc::UnboundedReceiver<PumpCommand>,
    backoff_ms: &mut u64,
) -> Result<bool, String> {
    let stream_url = format!("{}/stream", runtime.base_url);
    let response = attach_auth_headers(client.get(stream_url), runtime, spec, false)
        .send()
        .await
        .map_err(|err| format!("stream connect failed: {err}"))?;
    if !response.status().is_success() {
        return Err(format!("stream HTTP {}", response.status().as_u16()));
    }
    *backoff_ms = 500;

    fetch_status_and_emit(app, client, runtime, spec, tracker).await?;
    pull_events_and_emit(app, client, runtime, spec, tracker, false, false).await?;

    let mut parser = SseParser::default();
    let mut byte_stream = response.bytes_stream();
    let mut safety_ticker = tokio::time::interval(SAFETY_HEARTBEAT_INTERVAL);
    safety_ticker.tick().await;

    loop {
        tokio::select! {
            cmd = control_rx.recv() => {
                if handle_control_command(app, client, runtime, spec, tracker, cmd).await? {
                    return Ok(true);
                }
            },
            _ = safety_ticker.tick() => {
                tracker.expire_stale_pending_ack(SAFETY_HEARTBEAT_INTERVAL);
                let became_ready = fetch_status_and_emit(app, client, runtime, spec, tracker).await?;
                pull_events_and_emit(app, client, runtime, spec, tracker, became_ready, false).await?;
            }
            next_chunk = tokio::time::timeout(SSE_IDLE_TIMEOUT, byte_stream.next()) => {
                let chunk = next_chunk
                    .map_err(|_| "SSE stream idle timeout".to_string())?
                    .ok_or_else(|| "SSE stream closed".to_string())?
                    .map_err(|err| format!("SSE read error: {err}"))?;
                for frame in parser.push_bytes(&chunk) {
                    if let Some(signal) = parse_stream_signal(&frame) {
                        handle_signal(app, client, runtime, spec, tracker, signal).await?;
                    }
                }
            }
        }
    }
}

async fn sleep_backoff(
    control_rx: &mut mpsc::UnboundedReceiver<PumpCommand>,
    backoff_ms: &mut u64,
) -> bool {
    let stop_requested = tokio::select! {
        cmd = control_rx.recv() => matches!(cmd, Some(PumpCommand::Stop) | None),
        _ = tokio::time::sleep(Duration::from_millis(*backoff_ms)) => false,
    };
    *backoff_ms = (*backoff_ms * 2).min(5000);
    stop_requested
}

fn load_initial_cursor(app: &AppHandle, spec: &StreamAccountSpec) -> u64 {
    let db = app.state::<DbState>();
    let conn_guard = db.0.lock();
    match conn_guard {
        Ok(conn) => {
            let legacy = spec.legacy_cursor.unwrap_or(0);
            cursor_store::seed_cursor_if_zero(&conn, &spec.account_id, legacy).unwrap_or(0)
        }
        Err(_) => 0,
    }
}

pub async fn run_account_pump(
    app: AppHandle,
    spec: StreamAccountSpec,
    mut control_rx: mpsc::UnboundedReceiver<PumpCommand>,
) {
    let client = match Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .build()
    {
        Ok(built) => built,
        Err(err) => {
            emit_error(&app, &spec, None, format!("HTTP client init failed: {err}"));
            return;
        }
    };

    let mut tracker = PumpTracker::new(load_initial_cursor(&app, &spec));
    let mut backoff_ms: u64 = 500;

    loop {
        if let Ok(PumpCommand::Stop) = control_rx.try_recv() {
            return;
        }
        let runtime = match resolve_runtime_async(&app, &spec.session_account_id).await {
            Ok(rt) => rt,
            Err(err) => {
                emit_error(&app, &spec, None, err);
                if sleep_backoff(&mut control_rx, &mut backoff_ms).await {
                    return;
                }
                continue;
            }
        };
        match stream_session(
            &app,
            &client,
            &runtime,
            &spec,
            &mut tracker,
            &mut control_rx,
            &mut backoff_ms,
        )
        .await
        {
            Ok(true) => return,
            Ok(false) => {}
            Err(err) => {
                emit_error(&app, &spec, None, err);
                if sleep_backoff(&mut control_rx, &mut backoff_ms).await {
                    return;
                }
            }
        }
    }
}
