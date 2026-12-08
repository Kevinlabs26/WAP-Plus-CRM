// Status reconciliation and cursor/ack state tracking for Baileys background stream pumps.

use serde_json::Value;
use std::time::{Duration, Instant};

const DURABLE_EVENT_TYPES: &[&str] = &[
    "messages.sync",
    "messages.delete",
    "messages.ack",
    "messages.edit",
    "contacts.sync",
    "chats.delete",
    "history.sync_status",
];

pub struct PumpTracker {
    pub acknowledged_cursor: u64,
    pub last_spool_ack: u64,
    pub delivered_cursor: u64,
    pub pending_ack: bool,
    pub pending_ack_since: Option<Instant>,
    pub last_batch_full: bool,
    pub realtime_cursor: u64,
    pub known_seq: u64,
    pub known_live_seq: u64,
    pub last_status_rev: Option<u64>,
    pub storage_blocked: bool,
    pub identity_ready: bool,
    pub blocked_by_phone_mismatch: bool,
}

impl PumpTracker {
    pub fn new(initial_cursor: u64) -> Self {
        Self {
            acknowledged_cursor: initial_cursor,
            last_spool_ack: initial_cursor,
            delivered_cursor: initial_cursor,
            pending_ack: false,
            pending_ack_since: None,
            last_batch_full: false,
            realtime_cursor: 0,
            known_seq: initial_cursor,
            known_live_seq: 0,
            last_status_rev: None,
            storage_blocked: false,
            identity_ready: false,
            blocked_by_phone_mismatch: false,
        }
    }

    pub fn reset(&mut self) {
        self.acknowledged_cursor = 0;
        self.last_spool_ack = 0;
        self.delivered_cursor = 0;
        self.pending_ack = false;
        self.pending_ack_since = None;
        self.last_batch_full = false;
        self.realtime_cursor = 0;
        self.known_seq = 0;
        self.known_live_seq = 0;
        self.blocked_by_phone_mismatch = false;
    }

    /// Reconcile Baileys `/status` payload against expected phone without latching permanent
    /// mismatch while a session is still booting (`user.id` absent). Returns true when pulling
    /// just became unlocked.
    pub fn reconcile_status(&mut self, expected_phone: Option<&str>, payload: &Value) -> bool {
        self.storage_blocked = payload
            .get("syncStorage")
            .and_then(|value| value.get("blocked"))
            .and_then(|value| value.as_bool())
            .unwrap_or(false);

        let was_ready = self.identity_ready;
        let was_blocked = self.blocked_by_phone_mismatch;
        let expected = expected_phone.map(str::trim).filter(|value| !value.is_empty());

        match expected {
            None => {
                self.identity_ready = true;
                self.blocked_by_phone_mismatch = false;
                !was_ready || was_blocked
            }
            Some(expected_digits) => match extract_phone_from_status(payload).as_deref() {
                Some(actual) if actual == expected_digits => {
                    self.identity_ready = true;
                    self.blocked_by_phone_mismatch = false;
                    !was_ready || was_blocked
                }
                Some(_) => {
                    self.identity_ready = false;
                    self.blocked_by_phone_mismatch = true;
                    false
                }
                None => {
                    self.identity_ready = false;
                    self.blocked_by_phone_mismatch = false;
                    false
                }
            },
        }
    }

    /// Rewind unacknowledged delivery cursor when the frontend watcher remounts or reloads.
    pub fn reattach_frontend(&mut self) {
        self.delivered_cursor = self.acknowledged_cursor;
        self.pending_ack = false;
        self.pending_ack_since = None;
        self.last_batch_full = false;
        self.realtime_cursor = 0;
        self.last_status_rev = None;
    }

    /// Recover from an orphaned unacknowledged batch if the frontend missed an IPC ack.
    pub fn expire_stale_pending_ack(&mut self, max_age: Duration) -> bool {
        if self.pending_ack && self.pending_ack_since.is_some_and(|since| since.elapsed() >= max_age) {
            self.delivered_cursor = self.acknowledged_cursor;
            self.pending_ack = false;
            self.pending_ack_since = None;
            self.last_batch_full = false;
            return true;
        }
        false
    }

    pub fn next_event_limit(&self, checkpoint_only: bool) -> usize {
        if checkpoint_only || self.pending_ack {
            0
        } else if self.storage_blocked {
            200
        } else {
            40
        }
    }

    /// Rewind cursors when SQLite sits ahead of the sidecar spool (e.g., spool directory replaced).
    /// Returns `Some(true)` if the spool has backlog to re-pull, `Some(false)` if rewound on empty.
    pub fn detect_cursor_ahead_of_spool(
        &mut self,
        events_empty: bool,
        spool_sequence: Option<u64>,
    ) -> Option<bool> {
        if !events_empty {
            return None;
        }
        let spool_seq = spool_sequence?;
        if self.delivered_cursor <= spool_seq && self.acknowledged_cursor <= spool_seq {
            return None;
        }
        self.acknowledged_cursor = 0;
        self.last_spool_ack = 0;
        self.delivered_cursor = 0;
        self.pending_ack = false;
        self.pending_ack_since = None;
        self.last_batch_full = false;
        self.realtime_cursor = 0;
        self.known_seq = spool_seq;
        self.known_live_seq = 0;
        Some(spool_seq > 0)
    }
}

pub fn extract_phone_from_status(payload: &Value) -> Option<String> {
    let raw_id = payload.get("user")?.get("id")?.as_str()?;
    let digits = raw_id.split('@').next()?.split(':').next()?;
    if (7..=15).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit()) {
        Some(format!("+{digits}"))
    } else {
        None
    }
}

pub fn has_durable_events(response: &Value) -> bool {
    response
        .get("events")
        .and_then(|value| value.as_array())
        .map(|items| {
            items.iter().any(|event| {
                event
                    .get("type")
                    .and_then(|kind| kind.as_str())
                    .map(|kind| DURABLE_EVENT_TYPES.contains(&kind))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

pub fn response_has_payload(response: &Value) -> bool {
    let non_empty = |field: &str| {
        response
            .get(field)
            .and_then(|value| value.as_array())
            .map(|items| !items.is_empty())
            .unwrap_or(false)
    };
    non_empty("events")
        || non_empty("realtimeEvents")
        || non_empty("recentEvents")
        || response.get("gap").map(|value| !value.is_null()).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn startup_without_user_never_latches_mismatch_and_unlocks_once_connected() {
        let mut tracker = PumpTracker::new(10);
        let starting = json!({ "connection": "starting", "user": null });
        assert!(!tracker.reconcile_status(Some("+22501020304"), &starting));
        assert!(!tracker.identity_ready);
        assert!(!tracker.blocked_by_phone_mismatch);

        let connected = json!({ "connection": "connected", "user": { "id": "22501020304:12@s.whatsapp.net" } });
        assert!(tracker.reconcile_status(Some("+22501020304"), &connected));
        assert!(tracker.identity_ready);
        assert!(!tracker.blocked_by_phone_mismatch);

        // Subsequent heartbeats with unchanged matching phone stay steady without spurious force pulls.
        assert!(!tracker.reconcile_status(Some("+22501020304"), &connected));
    }

    #[test]
    fn real_phone_mismatch_blocks_and_clears_when_corrected() {
        let mut tracker = PumpTracker::new(0);
        let wrong = json!({ "connection": "connected", "user": { "id": "12025550199@s.whatsapp.net" } });
        assert!(!tracker.reconcile_status(Some("+12025550100"), &wrong));
        assert!(!tracker.identity_ready);
        assert!(tracker.blocked_by_phone_mismatch);

        let right = json!({ "connection": "connected", "user": { "id": "12025550100@s.whatsapp.net" } });
        assert!(tracker.reconcile_status(Some("+12025550100"), &right));
        assert!(tracker.identity_ready);
        assert!(!tracker.blocked_by_phone_mismatch);
    }

    #[test]
    fn reattach_rewinds_unacked_cursor_and_clears_pending_ack() {
        let mut tracker = PumpTracker::new(100);
        tracker.delivered_cursor = 140;
        tracker.pending_ack = true;
        tracker.pending_ack_since = Some(Instant::now());
        tracker.realtime_cursor = 140;
        tracker.last_status_rev = Some(3);

        tracker.reattach_frontend();
        assert_eq!(tracker.delivered_cursor, 100);
        assert!(!tracker.pending_ack);
        assert!(tracker.pending_ack_since.is_none());
        assert_eq!(tracker.realtime_cursor, 0);
        assert_eq!(tracker.last_status_rev, None);
    }

    #[test]
    fn rewinds_cursor_when_sqlite_exceeds_spool_sequence() {
        let mut tracker = PumpTracker::new(500);
        tracker.realtime_cursor = 500;
        assert_eq!(tracker.detect_cursor_ahead_of_spool(false, Some(10)), None);
        assert_eq!(tracker.detect_cursor_ahead_of_spool(true, Some(500)), None);
        assert_eq!(tracker.detect_cursor_ahead_of_spool(true, Some(12)), Some(true));
        assert_eq!(tracker.acknowledged_cursor, 0);
        assert_eq!(tracker.delivered_cursor, 0);
        assert_eq!(tracker.last_spool_ack, 0);
        assert_eq!(tracker.realtime_cursor, 0);
        assert_eq!(tracker.known_seq, 12);

        tracker.acknowledged_cursor = 50;
        tracker.delivered_cursor = 50;
        assert_eq!(tracker.detect_cursor_ahead_of_spool(true, Some(0)), Some(false));
        assert_eq!(tracker.delivered_cursor, 0);
    }

    #[test]
    fn chooses_event_limit_for_checkpoint_backpressure_and_normal_pulls() {
        let mut tracker = PumpTracker::new(0);
        assert_eq!(tracker.next_event_limit(false), 40);
        assert_eq!(tracker.next_event_limit(true), 0);
        tracker.storage_blocked = true;
        assert_eq!(tracker.next_event_limit(false), 200);
        assert_eq!(tracker.next_event_limit(true), 0);
        tracker.pending_ack = true;
        assert_eq!(tracker.next_event_limit(false), 0);
    }
}
