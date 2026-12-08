// HTTP status/events fetch helpers and backpressure application for Baileys stream pumps.

use super::cursor_store;
use super::tracker::{has_durable_events, response_has_payload, PumpTracker};
use super::{
    BaileysErrorPush, BaileysEventsPush, BaileysStatusPush, StreamAccountSpec,
    EVENT_BAILEYS_ERROR, EVENT_BAILEYS_EVENTS, EVENT_BAILEYS_STATUS,
};
use crate::baileys::BaileysRuntime;
use crate::db::DbState;
use reqwest::{Client, RequestBuilder};
use serde_json::Value;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

pub fn attach_auth_headers(
    builder: RequestBuilder,
    runtime: &BaileysRuntime,
    spec: &StreamAccountSpec,
    include_expected_phone: bool,
) -> RequestBuilder {
    let mut next = builder
        .header("X-Wap-Token", &runtime.token)
        .header("X-Wap-Account-Id", &spec.session_account_id);
    if include_expected_phone {
        if let Some(phone) = &spec.expected_phone {
            if !phone.is_empty() {
                next = next.header("X-Wap-Expected-Phone", phone);
            }
        }
    }
    next
}

pub fn emit_error(app: &AppHandle, spec: &StreamAccountSpec, status: Option<u16>, message: String) {
    let _ = app.emit(
        EVENT_BAILEYS_ERROR,
        BaileysErrorPush {
            account_id: spec.account_id.clone(),
            session_account_id: spec.session_account_id.clone(),
            epoch: spec.epoch,
            status,
            message,
        },
    );
}

pub async fn fetch_status_and_emit(
    app: &AppHandle,
    client: &Client,
    runtime: &BaileysRuntime,
    spec: &StreamAccountSpec,
    tracker: &mut PumpTracker,
) -> Result<bool, String> {
    let url = format!("{}/status", runtime.base_url);
    let response = attach_auth_headers(client.get(url), runtime, spec, false)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("status request failed: {err}"))?;
    let status_code = response.status();
    let payload: Value = response
        .json()
        .await
        .map_err(|err| format!("status decode failed: {err}"))?;
    if !status_code.is_success() {
        let msg = payload
            .get("error")
            .and_then(|value| value.as_str())
            .unwrap_or("Baileys status error")
            .to_string();
        emit_error(app, spec, Some(status_code.as_u16()), msg.clone());
        return Err(msg);
    }
    let became_ready = tracker.reconcile_status(spec.expected_phone.as_deref(), &payload);
    let _ = app.emit(
        EVENT_BAILEYS_STATUS,
        BaileysStatusPush {
            account_id: spec.account_id.clone(),
            session_account_id: spec.session_account_id.clone(),
            epoch: spec.epoch,
            status: payload,
        },
    );
    Ok(became_ready)
}

fn apply_events_payload(
    app: &AppHandle,
    spec: &StreamAccountSpec,
    tracker: &mut PumpTracker,
    payload: Value,
    sent_ack: u64,
    event_limit: usize,
) -> bool {
    tracker.blocked_by_phone_mismatch = false;
    let events_len = payload
        .get("events")
        .and_then(|value| value.as_array())
        .map(|items| items.len())
        .unwrap_or(0);
    let events_empty = events_len == 0;
    let spool_sequence = payload.get("spoolSequence").and_then(|value| value.as_u64());
    if let Some(has_backlog) = tracker.detect_cursor_ahead_of_spool(events_empty, spool_sequence) {
        let db = app.state::<DbState>();
        if let Ok(conn) = db.0.lock() {
            let _ = cursor_store::reset_cursor(&conn, &spec.account_id);
        }
        return has_backlog;
    }
    tracker.last_spool_ack = tracker.last_spool_ack.max(sent_ack);
    tracker.last_batch_full = event_limit > 0 && events_len >= event_limit;
    if let Some(next_cursor) = payload.get("cursor").and_then(|value| value.as_u64()) {
        if next_cursor < tracker.delivered_cursor && events_empty {
            tracker.delivered_cursor = 0;
        } else {
            tracker.delivered_cursor = next_cursor;
        }
    }
    if let Some(next_realtime) = payload.get("realtimeCursor").and_then(|value| value.as_u64()) {
        tracker.realtime_cursor = next_realtime;
    }

    if !events_empty && has_durable_events(&payload) {
        tracker.pending_ack = true;
        tracker.pending_ack_since = Some(Instant::now());
    } else if !tracker.pending_ack && tracker.delivered_cursor > tracker.acknowledged_cursor {
        let db = app.state::<DbState>();
        let saved_cursor = {
            db.0.lock().ok().and_then(|conn| {
                cursor_store::advance_cursor(&conn, &spec.account_id, tracker.delivered_cursor).ok()
            })
        };
        if let Some(saved) = saved_cursor {
            tracker.acknowledged_cursor = saved;
        }
    }

    if response_has_payload(&payload) {
        let _ = app.emit(
            EVENT_BAILEYS_EVENTS,
            BaileysEventsPush {
                account_id: spec.account_id.clone(),
                session_account_id: spec.session_account_id.clone(),
                epoch: spec.epoch,
                response: payload,
            },
        );
    }
    false
}

pub async fn pull_events_and_emit(
    app: &AppHandle,
    client: &Client,
    runtime: &BaileysRuntime,
    spec: &StreamAccountSpec,
    tracker: &mut PumpTracker,
    force: bool,
    checkpoint_only: bool,
) -> Result<(), String> {
    let expects_phone = spec
        .expected_phone
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    if expects_phone && !tracker.identity_ready {
        return Ok(());
    }
    if tracker.blocked_by_phone_mismatch && !force {
        return Ok(());
    }
    for attempt in 0..2 {
        let event_limit = tracker.next_event_limit(checkpoint_only && attempt == 0);
        let sent_ack = tracker.acknowledged_cursor;
        let recent_suffix = if !checkpoint_only && tracker.realtime_cursor == 0 {
            "&recent=1&recentLimit=1000"
        } else {
            ""
        };
        let url = format!(
            "{}/events?after={}&ack={}&realtimeAfter={}&limit={}{}",
            runtime.base_url,
            tracker.delivered_cursor,
            sent_ack,
            tracker.realtime_cursor,
            event_limit,
            recent_suffix
        );
        let response = attach_auth_headers(client.get(url), runtime, spec, true)
            .timeout(HTTP_REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|err| format!("events request failed: {err}"))?;
        let status_code = response.status();
        let payload: Value = response
            .json()
            .await
            .map_err(|err| format!("events decode failed: {err}"))?;
        if status_code.as_u16() == 409 {
            tracker.blocked_by_phone_mismatch = true;
            tracker.identity_ready = false;
            let msg = payload
                .get("error")
                .and_then(|value| value.as_str())
                .unwrap_or("Account phone mismatch")
                .to_string();
            emit_error(app, spec, Some(409), msg);
            return Ok(());
        }
        if !status_code.is_success() {
            let msg = payload
                .get("error")
                .and_then(|value| value.as_str())
                .unwrap_or("Baileys events error")
                .to_string();
            emit_error(app, spec, Some(status_code.as_u16()), msg.clone());
            return Err(msg);
        }
        if !apply_events_payload(app, spec, tracker, payload, sent_ack, event_limit) {
            break;
        }
    }
    Ok(())
}
