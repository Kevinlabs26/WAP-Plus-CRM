// Shared data types for the Baileys background stream engine.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const EVENT_BAILEYS_STATUS: &str = "baileys://status";
pub const EVENT_BAILEYS_EVENTS: &str = "baileys://events";
pub const EVENT_BAILEYS_ERROR: &str = "baileys://error";

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StreamAccountSpec {
    pub account_id: String,
    pub session_account_id: String,
    #[serde(default)]
    pub expected_phone: Option<String>,
    #[serde(default)]
    pub epoch: u64,
    #[serde(default)]
    pub priority: bool,
    #[serde(default)]
    pub legacy_cursor: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaileysStatusPush {
    pub account_id: String,
    pub session_account_id: String,
    pub epoch: u64,
    pub status: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaileysEventsPush {
    pub account_id: String,
    pub session_account_id: String,
    pub epoch: u64,
    pub response: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaileysErrorPush {
    pub account_id: String,
    pub session_account_id: String,
    pub epoch: u64,
    pub status: Option<u16>,
    pub message: String,
}

pub enum PumpCommand {
    Ack { epoch: u64, cursor: u64 },
    Refresh,
    Reattach,
    ResetCursor { epoch: u64 },
    Stop,
}
