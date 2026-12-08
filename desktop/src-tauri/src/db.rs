//! SQLite 持久化 — 专业桌面 CRM 数据层
//! 表：phones / contacts / chats / messages / follow_ups / activities / settings

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

pub struct DbState(pub Mutex<Connection>);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    pub phones: Vec<Value>,
    pub contacts: Vec<Value>,
    pub chats: Vec<Value>,
    pub messages: Vec<Value>,
    #[serde(default, alias = "follow_ups")]
    pub follow_ups: Vec<Value>,
    #[serde(default)]
    pub activities: Vec<Value>,
    #[serde(default)]
    pub settings: Value,
    /// 会话草稿独立保存，设置增量不得覆盖或清空它们。
    #[serde(default)]
    pub draft_reply_by_chat_id: serde_json::Map<String, Value>,
    /// 克制群发战役（前端 PersistSlice.broadcastCampaigns）
    #[serde(default, alias = "broadcast_campaigns")]
    pub broadcast_campaigns: Vec<Value>,
    /// 前端 persistDirty：未列出的表跳过 upsert（省大库保存）
    #[serde(default)]
    pub dirty: Option<PersistDirtyFlags>,
    /** 增量保存时明确删除的消息 id。 */
    #[serde(default)]
    pub deleted_message_ids: Vec<String>,
    /** 完整备份恢复：消息和活动表以本快照为准。 */
    #[serde(default)]
    pub replace_messages: bool,
    #[serde(default)]
    pub chat_message_remaps: Vec<ChatMessageRemap>,
    #[serde(default)]
    pub chat_account_remaps: Vec<ChatAccountRemap>,
    #[serde(default)]
    pub row_deltas: Option<RowDeltas>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RowDeltas {
    // 存在时 contacts/chats 只携带变更行，这里列出明确删除的 id。
    pub contacts: Option<Vec<String>>,
    pub chats: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRemap {
    pub from_chat_id: String,
    pub to_chat_id: String,
    pub contact_id: String,
    pub account_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAccountRemap {
    pub chat_id: String,
    pub from_account_id: String,
    pub to_account_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistDirtyFlags {
    #[serde(default)]
    pub phones: bool,
    #[serde(default)]
    pub contacts: bool,
    #[serde(default)]
    pub chats: bool,
    #[serde(default)]
    pub messages: bool,
    #[serde(default)]
    pub follow_ups: bool,
    #[serde(default)]
    pub activities: bool,
    #[serde(default)]
    pub settings: bool,
    #[serde(default)]
    pub drafts: bool,
    #[serde(default)]
    pub broadcast_campaigns: bool,
}

impl PersistDirtyFlags {
    fn all_true() -> Self {
        Self {
            phones: true,
            contacts: true,
            chats: true,
            messages: true,
            follow_ups: true,
            activities: true,
            settings: true,
            drafts: true,
            broadcast_campaigns: true,
        }
    }
}

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {e}"))?;
    Ok(dir.join("wap-plus.db"))
}

pub fn open_db(app: &AppHandle) -> Result<Connection, String> {
    let path = db_path(app)?;
    let conn = crate::db_encryption::open(&path)?;
    // WAL + 合理缓存，降低 bridge/UI 并发写时的卡顿与 SQLITE_BUSY
    conn.execute_batch(
        r#"
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 20000;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16000;
        "#,
    )
    .map_err(|e| e.to_string())?;
    migrate(&conn)?;
    tracing::info!(path = %path.display(), "sqlite ready");
    Ok(conn)
}

pub fn open_db_readonly(app: &AppHandle) -> Result<Connection, String> {
    let path = db_path(app)?;
    crate::db_encryption::open_readonly(&path)
}

// Cover the small history facts so startup need not repeatedly parse every message body.
const HISTORY_FACTS_INDEX_SQL: &str = r#"
CREATE INDEX IF NOT EXISTS idx_messages_history_facts ON messages(
    chat_id, sent_at,
    json_extract(json, '$.direction'),
    COALESCE(json_extract(json, '$.mediaType'), ''),
    COALESCE(json_extract(json, '$.systemKind'), ''),
    COALESCE(json_extract(json, '$.deliveryStatus'), 'sent'),
    COALESCE(json_extract(json, '$.deliveryUncertain'), 0),
    COALESCE(NULLIF(json_extract(json, '$.accountId'), ''), NULLIF(json_extract(json, '$.deviceId'), ''), ''),
    COALESCE(json_extract(json, '$.nextAttemptAt'), ''), id
);
"#;

const BOOT_OUTBOX_FILTER: &str = r#"
    json_extract(json, '$.direction') = 'out'
    AND (
        COALESCE(json_extract(json, '$.deliveryStatus'), 'sent') IN ('queued', 'pending')
        OR (COALESCE(json_extract(json, '$.deliveryStatus'), 'sent') = 'failed'
            AND COALESCE(json_extract(json, '$.nextAttemptAt'), '') != '')
        OR (COALESCE(json_extract(json, '$.systemKind'), '') = 'ai_proactive'
            AND COALESCE(json_extract(json, '$.deliveryUncertain'), 0) = 1
            AND COALESCE(json_extract(json, '$.deliveryStatus'), '') NOT IN ('sent', 'server', 'delivered', 'read', 'played'))
    )
"#;

const CHAT_HISTORY_SUMMARY_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS chat_history_summary (
    chat_id TEXT PRIMARY KEY NOT NULL,
    dirty INTEGER NOT NULL DEFAULT 1,
    foreign_owner INTEGER NOT NULL DEFAULT 0,
    has_outgoing INTEGER NOT NULL DEFAULT 0,
    has_history INTEGER NOT NULL DEFAULT 0,
    latest TEXT,
    first TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_history_dirty ON chat_history_summary(chat_id) WHERE dirty = 1;

CREATE TRIGGER IF NOT EXISTS chat_history_chat_insert AFTER INSERT ON chats BEGIN
    INSERT OR IGNORE INTO chat_history_summary(chat_id) VALUES (NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS chat_history_chat_delete AFTER DELETE ON chats BEGIN
    DELETE FROM chat_history_summary WHERE chat_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS chat_history_chat_owner AFTER UPDATE OF json ON chats
WHEN json_extract(OLD.json, '$.accountId') IS NOT json_extract(NEW.json, '$.accountId')
  OR json_extract(OLD.json, '$.phoneId') IS NOT json_extract(NEW.json, '$.phoneId')
BEGIN
    UPDATE chat_history_summary SET dirty = 1 WHERE chat_id = NEW.id AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS chat_history_message_insert AFTER INSERT ON messages BEGIN
    UPDATE chat_history_summary SET dirty = 1 WHERE chat_id = NEW.chat_id AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS chat_history_message_delete AFTER DELETE ON messages BEGIN
    UPDATE chat_history_summary SET dirty = 1 WHERE chat_id = OLD.chat_id AND dirty = 0;
END;
CREATE TRIGGER IF NOT EXISTS chat_history_message_update AFTER UPDATE OF json, chat_id, sent_at ON messages
WHEN OLD.chat_id IS NOT NEW.chat_id OR OLD.sent_at IS NOT NEW.sent_at
  OR json_extract(OLD.json, '$.direction') IS NOT json_extract(NEW.json, '$.direction')
  OR json_extract(OLD.json, '$.mediaType') IS NOT json_extract(NEW.json, '$.mediaType')
  OR json_extract(OLD.json, '$.systemKind') IS NOT json_extract(NEW.json, '$.systemKind')
  OR json_extract(OLD.json, '$.deliveryStatus') IS NOT json_extract(NEW.json, '$.deliveryStatus')
  OR json_extract(OLD.json, '$.deliveryUncertain') IS NOT json_extract(NEW.json, '$.deliveryUncertain')
  OR json_extract(OLD.json, '$.accountId') IS NOT json_extract(NEW.json, '$.accountId')
  OR json_extract(OLD.json, '$.deviceId') IS NOT json_extract(NEW.json, '$.deviceId')
BEGIN
    UPDATE chat_history_summary SET dirty = 1 WHERE chat_id IN (OLD.chat_id, NEW.chat_id) AND dirty = 0;
END;
"#;

pub(crate) fn migrate(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS phones (
            id TEXT PRIMARY KEY NOT NULL,
            json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS contacts (
            id TEXT PRIMARY KEY NOT NULL,
            json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chats (
            id TEXT PRIMARY KEY NOT NULL,
            json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS blocked_chat_remaps (
            chat_id TEXT PRIMARY KEY NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY NOT NULL,
            chat_id TEXT,
            json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS follow_ups (
            id TEXT PRIMARY KEY NOT NULL,
            json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS activities (
            id TEXT PRIMARY KEY NOT NULL,
            contact_id TEXT,
            at_ts TEXT,
            json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id);
        CREATE INDEX IF NOT EXISTS idx_activities_contact ON activities(contact_id);
        "#,
    )
    .map_err(|e| e.to_string())?;

    // —— schema 演进（用 meta.schema_version 门闩，避免每次启动全表 UPDATE）——
    let schema_version: i64 = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| {
                let s: String = r.get(0)?;
                Ok(s.parse::<i64>().unwrap_or(0))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(0);

    // v2: messages.sent_at
    let has_sent_at = table_has_column(conn, "messages", "sent_at")?;
    if !has_sent_at {
        conn.execute("ALTER TABLE messages ADD COLUMN sent_at TEXT", [])
            .map_err(|e| e.to_string())?;
    }
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_messages_chat_sent ON messages(chat_id, sent_at);",
    )
    .map_err(|e| e.to_string())?;

    // v3: content_hash（保存时只比 hash，不加载全表 json）+ 全局 sent_at 索引
    let has_hash = table_has_column(conn, "messages", "content_hash")?;
    if !has_hash {
        conn.execute("ALTER TABLE messages ADD COLUMN content_hash TEXT", [])
            .map_err(|e| e.to_string())?;
    }
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_messages_sent_global ON messages(sent_at DESC, id DESC);
         CREATE INDEX IF NOT EXISTS idx_messages_wa_message_id ON messages(json_extract(json, '$.waMessageId'));
         CREATE INDEX IF NOT EXISTS idx_messages_wa_key_id ON messages(json_extract(json, '$.waKey.id'));
         CREATE INDEX IF NOT EXISTS idx_messages_auto_reply ON messages(chat_id, sent_at, id)
           WHERE COALESCE(json_extract(json, '$.systemKind'), '') = 'ai_auto_reply';",
    )
    .map_err(|e| e.to_string())?;

    // 仅在版本升级时做一次 sent_at / hash 回填（禁止每次 open 全表 json_extract）
    if schema_version < 3 {
        conn.execute_batch(
            r#"
            UPDATE messages
              SET sent_at = COALESCE(json_extract(json, '$.sentAt'), '')
              WHERE sent_at IS NULL OR sent_at = '';
            "#,
        )
        .map_err(|e| e.to_string())?;
        tracing::info!(
            from = schema_version,
            "sqlite migrate → v3 (sent_at backfill once)"
        );
    }

    // Keep the search rowid stable even if SQLite rewrites the messages table's implicit rowids.
    if schema_version < 6 || !fts_available(conn) {
        let rebuilt = (|| -> rusqlite::Result<()> {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(
                r#"
                DROP TABLE IF EXISTS messages_fts_keys;
                DROP TABLE IF EXISTS messages_fts;
                CREATE VIRTUAL TABLE messages_fts USING fts5(
                  id UNINDEXED,
                  body,
                  caption,
                  filename,
                  tokenize = 'unicode61'
                );
                CREATE TABLE messages_fts_keys (
                    rowid INTEGER PRIMARY KEY,
                    id TEXT NOT NULL UNIQUE
                );
                INSERT INTO messages_fts_keys(id) SELECT id FROM messages;
                INSERT INTO messages_fts(rowid, id, body, caption, filename)
                SELECT k.rowid, m.id,
                       coalesce(json_extract(m.json, '$.body'), ''),
                       coalesce(json_extract(m.json, '$.mediaCaption'), ''),
                       coalesce(json_extract(m.json, '$.mediaFileName'), '')
                FROM messages m JOIN messages_fts_keys k ON k.id = m.id;
                CREATE TRIGGER messages_fts_keys_delete AFTER DELETE ON messages_fts_keys
                BEGIN
                    DELETE FROM messages_fts WHERE rowid = OLD.rowid;
                END;
                "#,
            )?;
            tx.commit()
        })();
        if let Err(error) = rebuilt {
            drop_fts(conn).map_err(|e| e.to_string())?;
            tracing::warn!(%error, "sqlite FTS5 rebuild failed; search keeps LIKE fallback");
        } else {
            tracing::info!("sqlite migrate → v6 (messages_fts rebuilt)");
        }
    }

    // v5: inline Base64 只是一层可重建缓存，不应跟随 CRM 主快照跨 IPC / 全表加载。
    if schema_version < 5 {
        let contacts_cleaned = conn
            .execute(
                r#"
                UPDATE contacts
                SET json = json_remove(json, '$.avatarFullUrl')
                WHERE json_type(json, '$.avatarFullUrl') = 'text'
                  AND json_extract(json, '$.avatarFullUrl') LIKE 'data:%'
                "#,
                [],
            )
            .map_err(|e| e.to_string())?;
        let mut messages_cleaned = 0usize;
        for (field, require_large) in [
            ("mediaUrl", true),
            ("mediaThumbUrl", true),
            ("senderAvatarUrl", false),
        ] {
            let large = if require_large {
                format!(" AND length(json_extract(json, '$.{field}')) > 8000")
            } else {
                String::new()
            };
            messages_cleaned += conn
                .execute(
                    &format!(
                        "UPDATE messages
                         SET json = json_remove(json, '$.{field}'), content_hash = NULL
                         WHERE json_type(json, '$.{field}') = 'text'
                           AND json_extract(json, '$.{field}') LIKE 'data:%'{large}"
                    ),
                    [],
                )
                .map_err(|e| e.to_string())?;
        }
        tracing::info!(
            contacts_cleaned,
            messages_cleaned,
            "sqlite migrate -> v5 (inline media stripped)"
        );
    }

    conn.execute_batch(HISTORY_FACTS_INDEX_SQL).map_err(|e| e.to_string())?;
    conn.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS idx_messages_boot_outbox ON messages(id) WHERE {BOOT_OUTBOX_FILTER};"
    )).map_err(|e| e.to_string())?;
    let summary_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'chat_history_summary')", [], |row| row.get(0)
    ).map_err(|e| e.to_string())?;
    if schema_version < 9 || !summary_exists {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute_batch(CHAT_HISTORY_SUMMARY_SCHEMA).map_err(|e| e.to_string())?;
        tx.execute("INSERT OR IGNORE INTO chat_history_summary(chat_id) SELECT id FROM chats", [])
            .map_err(|e| e.to_string())?;
        if schema_version < 9 {
            tx.execute("UPDATE chat_history_summary SET dirty = 1 WHERE dirty = 0 AND has_outgoing = 0 AND latest IS NOT NULL", [])
                .map_err(|e| e.to_string())?;
            tx.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '9')", [])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn table_has_column(conn: &Connection, table: &str, col: &str) -> Result<bool, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let name: String = row.get(1).map_err(|e| e.to_string())?;
        if name == col {
            return Ok(true);
        }
    }
    Ok(false)
}

fn content_hash(s: &str) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    s.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// 同步某表：SQLite 侧 WHERE json IS NOT excluded.json 跳过未变行，
/// **不再**把全表 json 读进 Rust HashMap（大库保存主路径优化）。
fn upsert_json_table(
    tx: &rusqlite::Transaction<'_>,
    table: &str,
    rows: &[(String, String)],
    deleted_ids: Option<&[String]>,
) -> Result<(usize, usize, usize), String> {
    let keep = format!("_keep_{table}");
    if deleted_ids.is_none() {
        tx.execute_batch(&format!(
        "CREATE TEMP TABLE IF NOT EXISTS {keep}(id TEXT PRIMARY KEY NOT NULL); DELETE FROM {keep};"
    ))
        .map_err(|e| e.to_string())?;
    }

    let insert_keep = format!("INSERT OR IGNORE INTO {keep}(id) VALUES (?1)");
    // ON CONFLICT DO UPDATE … WHERE 不同才写，避免无意义刷盘
    let upsert = format!(
        "INSERT INTO {table}(id, json) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json
         WHERE {table}.json IS NOT excluded.json"
    );
    let mut written = 0usize;
    let mut skipped = 0usize;
    for (id, json) in rows {
        if deleted_ids.is_none() {
            tx.execute(&insert_keep, params![id])
                .map_err(|e| e.to_string())?;
        }
        let n = tx
            .execute(&upsert, params![id, json])
            .map_err(|e| e.to_string())?;
        if n > 0 {
            written += 1;
        } else {
            skipped += 1;
        }
    }
    if let Some(ids) = deleted_ids {
        let mut deleted = 0;
        for id in ids {
            if id.is_empty() || rows.iter().any(|row| row.0 == *id) {
                return Err("增量删除 id 为空或与更新记录冲突".into());
            }
            if table == "contacts" {
                tx.execute(
                    "DELETE FROM activities WHERE json_extract(json, '$.contactId') = ?1",
                    params![id],
                )
                .map_err(|e| e.to_string())?;
            }
            deleted += tx
                .execute(&format!("DELETE FROM {table} WHERE id = ?1"), params![id])
                .map_err(|e| e.to_string())?;
        }
        return Ok((written, skipped, deleted));
    }
    if table == "contacts" {
        tx.execute(
            "DELETE FROM activities WHERE json_extract(json, '$.contactId') IN (SELECT id FROM contacts WHERE id NOT IN (SELECT id FROM _keep_contacts))", []
        ).map_err(|e| e.to_string())?;
    }
    let deleted = tx
        .execute(
            &format!("DELETE FROM {table} WHERE id NOT IN (SELECT id FROM {keep})"),
            [],
        )
        .map_err(|e| e.to_string())?;
    Ok((written, skipped, deleted))
}

fn blocked_chat_remap_ids(conn: &Connection) -> Result<HashSet<String>, String> {
    let mut stmt = conn.prepare("SELECT chat_id FROM blocked_chat_remaps").map_err(|e| e.to_string())?;
    let ids = stmt.query_map([], |row| row.get(0)).map_err(|e| e.to_string())?;
    ids.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

fn chat_has_foreign_owner(
    conn: &Connection,
    chat_id: &str,
    source: &str,
    target: &str,
) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE chat_id = ?1 AND COALESCE(NULLIF(json_extract(json, '$.accountId'), ''), NULLIF(json_extract(json, '$.deviceId'), ''), '') NOT IN ('', ?2, ?3))
             OR EXISTS(SELECT 1 FROM chats WHERE id = ?1 AND COALESCE(NULLIF(json_extract(json, '$.accountId'), ''), NULLIF(json_extract(json, '$.phoneId'), ''), '') NOT IN ('', ?2, ?3))",
        params![chat_id, source, target],
        |row| row.get(0),
    ).map_err(|e| e.to_string())
}

fn fts_available(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages_fts' LIMIT 1",
        [],
        |_| Ok(1i32),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

fn drop_fts(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("DROP TABLE IF EXISTS messages_fts_keys; DROP TABLE IF EXISTS messages_fts;")
}

/// 查询串是否包含 CJK 字符（中日韩）。FTS5 默认分词对 CJK 子串搜索无效，
/// 这类查询需要保留 LIKE 回退路径。
fn query_has_cjk(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(c as u32,
            0x3400..=0x4DBF   // CJK 扩展 A
            | 0x4E00..=0x9FFF // CJK 基本区
            | 0x3040..=0x30FF // 平假名/片假名
            | 0xAC00..=0xD7AF // 谚文
            | 0xF900..=0xFAFF // CJK 兼容表意
        )
    })
}

fn upsert_message_fts(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    body: &str,
    caption: &str,
    filename: &str,
) -> Result<(), String> {
    tx.execute("INSERT OR IGNORE INTO messages_fts_keys(id) VALUES (?1)", [id])
        .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR REPLACE INTO messages_fts(rowid, id, body, caption, filename)
         SELECT rowid, id, ?2, ?3, ?4 FROM messages_fts_keys WHERE id = ?1",
        params![id, body, caption, filename],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn id_of(v: &Value) -> Option<String> {
    v.get("id").and_then(|x| x.as_str()).map(|s| s.to_string())
}

fn ack_rank(status: &str) -> u8 {
    match status {
        "sent" => 1,
        "server" => 2,
        "delivered" => 3,
        "read" => 4,
        "played" => 5,
        _ => 0,
    }
}

pub(crate) fn read_json_text(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<String> {
    match row.get_ref(index)? {
        rusqlite::types::ValueRef::Text(bytes) => {
            // Preserve legacy rows with damaged text; never rewrite their original bytes on read.
            match std::str::from_utf8(bytes) {
                Ok(text) => Ok(text.to_owned()),
                Err(error) => {
                    tracing::warn!(
                        index,
                        offset = error.valid_up_to(),
                        "invalid UTF-8 in stored JSON; replacing unreadable characters"
                    );
                    Ok(String::from_utf8_lossy(bytes).into_owned())
                }
            }
        }
        _ => row.get(index),
    }
}

const ACK_MESSAGE_ROWS_SQL: &str = "SELECT id, json FROM messages WHERE (id = ?1 OR json_extract(json, '$.waMessageId') = ?1 OR json_extract(json, '$.waKey.id') = ?1) AND COALESCE(NULLIF(json_extract(json, '$.accountId'), ''), json_extract(json, '$.deviceId'), '') = ?2";

const SIDEBAR_TAIL_SQL: &str = r#"
    SELECT m.id, m.sent_at, json_extract(m.json, '$.body'),
           json_extract(m.json, '$.direction'), json_extract(m.json, '$.deliveryStatus')
    FROM messages m WHERE m.chat_id = ?1
      AND coalesce(nullif(json_extract(m.json, '$.accountId'), ''), json_extract(m.json, '$.deviceId'), '') IN ('', ?2)
      AND coalesce(json_extract(m.json, '$.mediaType'), '') != 'system'
      AND coalesce(json_extract(m.json, '$.systemKind'), '') IN
          ('', 'ai_auto_reply', 'broadcast_campaign', 'scheduled_message', 'scheduled_plan')
      AND json_extract(m.json, '$.direction') IN ('in', 'out')
    ORDER BY m.sent_at DESC, m.id DESC LIMIT 1
"#;

fn receipt_recipient(value: &str) -> String {
    let address = value.trim().to_ascii_lowercase();
    let digits = address.trim_start_matches('+');
    if (7..=15).contains(&digits.len()) && digits.bytes().all(|c| c.is_ascii_digit()) {
        return format!("{digits}@s.whatsapp.net");
    }
    let Some((user, domain)) = address.split_once('@') else { return address };
    let user = user.rsplit_once(':')
        .filter(|(_, suffix)| !suffix.is_empty() && suffix.bytes().all(|c| c.is_ascii_digit()))
        .map_or(user, |(user, _)| user);
    format!("{user}@{}", if domain == "c.us" { "s.whatsapp.net" } else { domain })
}

pub fn update_message_acks(
    conn: &Connection,
    items: &[Value],
    account_id: &str,
) -> Result<Vec<Value>, String> {
    if account_id.is_empty() {
        return Err("回执缺少账号".into());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut batch_messages = std::collections::BTreeMap::new();
    for item in items {
        let key = item.get("id").and_then(Value::as_str).unwrap_or("");
        let ack = item.get("ack").and_then(Value::as_str).unwrap_or("");
        let recipient = receipt_recipient(item["remoteJid"].as_str().unwrap_or(""));
        if key.is_empty() || !recipient.contains('@') || item["fromMe"].as_bool() != Some(true)
            || (ack != "failed" && ack_rank(ack) == 0) {
            continue;
        }
        let rows: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare(ACK_MESSAGE_ROWS_SQL)
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![key, account_id], |r| {
                    Ok((r.get(0)?, read_json_text(r, 1)?))
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
        };
        for (id, json) in rows {
            let mut message: Value = serde_json::from_str(&json).map_err(|e| e.to_string())?;
            let stored_recipient = [&message["waKey"]["remoteJid"], &message["groupJid"], &message["phoneE164"]]
                .into_iter().filter_map(Value::as_str).find(|value| !value.is_empty()).unwrap_or("");
            let stored_id = [&message["waMessageId"], &message["waKey"]["id"]]
                .into_iter().filter_map(Value::as_str).find(|value| !value.is_empty())
                .or_else(|| (!id.starts_with("msg-")).then_some(id.as_str()));
            let alternate = message["waKey"]["remoteJidAlt"].as_str().unwrap_or("");
            if message["direction"].as_str() != Some("out") || stored_id != Some(key)
                || (receipt_recipient(stored_recipient) != recipient && receipt_recipient(alternate) != recipient) {
                continue;
            }
            let verified_rank = ack_rank(message["waReceiptStatus"].as_str().unwrap_or(""));
            let rejected = message["waSendRejected"].as_bool() == Some(true);
            if ack == "failed" {
                if verified_rank >= 3 { continue; }
                message["waSendRejected"] = Value::Bool(true);
                message["lastError"] = Value::String(item["error"].as_str().unwrap_or("WhatsApp 拒绝消息").to_owned());
            } else if ack_rank(ack) >= 3 {
                if verified_rank >= ack_rank(ack) { continue; }
                message["waReceiptStatus"] = Value::String(ack.to_owned());
                if let Some(fields) = message.as_object_mut() {
                    fields.remove("lastError");
                    fields.remove("waSendRejected");
                }
            } else {
                if rejected || ack_rank(message["deliveryStatus"].as_str().unwrap_or("")) >= ack_rank(ack) { continue; }
                if ack == "server" {
                    if let Some(fields) = message.as_object_mut() { fields.remove("lastError"); }
                }
            }
            if ack != "sent" {
                message["deliveryUncertain"] = Value::Bool(false);
                if let Some(fields) = message.as_object_mut() { fields.remove("nextAttemptAt"); }
            }
            message["deliveryStatus"] = Value::String(ack.to_string());
            let updated = serde_json::to_string(&message).map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE messages SET json = ?1, content_hash = ?2 WHERE id = ?3",
                params![updated, content_hash(&updated), id],
            )
            .map_err(|e| e.to_string())?;
            let chat_id = message["chatId"].as_str().unwrap_or("");
            let sidebar_tail = !chat_id.is_empty() && tx.prepare_cached(SIDEBAR_TAIL_SQL)
                .and_then(|mut stmt| stmt.query_row(params![chat_id, account_id], |row| row.get::<_, String>(0)).optional())
                .map_err(|e| e.to_string())?.as_deref() == Some(id.as_str());
            if matches!(message["systemKind"].as_str(), Some("scheduled_plan" | "broadcast_campaign")) {
                if sidebar_tail { message["sidebarTail"] = Value::Bool(true); }
                batch_messages.insert(id, message);
            } else if sidebar_tail {
                batch_messages.insert(id, serde_json::json!({
                    "id": message["id"], "chatId": message["chatId"], "accountId": account_id,
                    "direction": "out", "sentAt": message["sentAt"], "body": message["body"],
                    "deliveryStatus": message["deliveryStatus"], "sidebarTail": true,
                }));
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(batch_messages.into_values().collect())
}

pub fn update_message_edits(conn: &Connection, items: &[Value], account_id: &str) -> Result<(), String> {
    if account_id.is_empty() {
        return Err("消息编辑缺少账号".into());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut has_fts = fts_available(&tx);
    for item in items {
        let (Some(key), Some(jid), Some(body), Some(from_me), Some(edited_at)) = (
            item["id"].as_str(), item["remoteJid"].as_str(), item["body"].as_str(),
            item["fromMe"].as_bool(), item["editedAt"].as_f64(),
        ) else { continue };
        if key.is_empty() || jid.is_empty() || body.trim().is_empty() || body.encode_utf16().count() > 20_000 || edited_at < 0.0 {
            continue;
        }
        let rows: Vec<(String, String)> = {
            let mut stmt = tx.prepare(ACK_MESSAGE_ROWS_SQL).map_err(|e| e.to_string())?;
            let rows = stmt.query_map(params![key, account_id], |r| Ok((r.get(0)?, read_json_text(r, 1)?)))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
        };
        for (id, json) in rows {
            let mut message: Value = serde_json::from_str(&json).map_err(|e| e.to_string())?;
            if (message["direction"].as_str() == Some("out")) != from_me
                || message["waKey"]["remoteJid"].as_str().is_some_and(|stored| stored != jid)
                || message["remoteEditedAt"].as_f64().unwrap_or(0.0) > edited_at {
                continue;
            }
            if message["body"].as_str() != Some(body) {
                if let Some(fields) = message.as_object_mut() {
                    fields.remove("translation");
                    fields.remove("translationLang");
                }
            }
            message["body"] = Value::String(body.to_owned());
            message["edited"] = Value::Bool(true);
            message["remoteEditedAt"] = item["editedAt"].clone();
            let updated = serde_json::to_string(&message).map_err(|e| e.to_string())?;
            tx.execute("UPDATE messages SET json = ?1, content_hash = ?2 WHERE id = ?3",
                params![updated, content_hash(&updated), id]).map_err(|e| e.to_string())?;
            if has_fts {
                let caption = message["mediaCaption"].as_str().unwrap_or("");
                let filename = message["mediaFileName"].as_str().unwrap_or("");
                if let Err(error) = upsert_message_fts(&tx, &id, body, caption, filename) {
                    drop_fts(&tx).map_err(|e| e.to_string())?;
                    has_fts = false;
                    tracing::warn!(%error, "sqlite FTS5 write failed; search keeps LIKE fallback");
                }
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

pub fn save_snapshot(conn: &Connection, snap: &AppSnapshot) -> Result<(), String> {
    // dirty=None → 全量（兼容旧前端 / force 保存）。在事务前拒绝超限，保留原数据。
    let dirty = snap
        .dirty
        .clone()
        .unwrap_or_else(PersistDirtyFlags::all_true);
    let row_deltas = if snap.replace_messages {
        None
    } else {
        snap.row_deltas.as_ref()
    };
    let drafts_json = if dirty.drafts {
        Some(serialize_chat_drafts(&snap.draft_reply_by_chat_id)?)
    } else {
        None
    };
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut total_written = 0usize;
    let mut total_skipped = 0usize;
    let mut total_deleted = 0usize;

    let mut blocked = blocked_chat_remap_ids(&tx)?;
    let original_blocked_count = blocked.len();
    let mut rejected_targets = HashSet::new();
    if snap.replace_messages {
        tx.execute("DELETE FROM blocked_chat_remaps", []).map_err(|e| e.to_string())?;
        blocked.clear();
    } else {
        let repairs: HashMap<_, _> = snap.chat_account_remaps.iter()
            .map(|remap| (remap.chat_id.as_str(), remap)).collect();
        for remap in &snap.chat_account_remaps {
            if remap.chat_id.is_empty() || remap.to_account_id.is_empty()
                || remap.from_account_id == remap.to_account_id
            {
                return Err("聊天归属纠偏参数无效".into());
            }
            if !blocked.contains(&remap.chat_id)
                && chat_has_foreign_owner(&tx, &remap.chat_id, &remap.from_account_id, &remap.to_account_id)?
            {
                blocked.insert(remap.chat_id.clone());
            }
        }
        for remap in &snap.chat_message_remaps {
            // A compatible account repair and subsequent merge are one decision.
            let source_repair = repairs.get(remap.from_chat_id.as_str());
            let target_repair = repairs.get(remap.to_chat_id.as_str());
            let account = remap.account_id.as_str();
            let from = source_repair.map_or(account, |repair| repair.from_account_id.as_str());
            let target_from = target_repair.map_or(account, |repair| repair.from_account_id.as_str());
            if !blocked.contains(&remap.from_chat_id)
                && (source_repair.is_some_and(|repair| repair.to_account_id != account)
                    || target_repair.is_some_and(|repair| repair.to_account_id != account)
                    || chat_has_foreign_owner(&tx, &remap.from_chat_id, from, account)?
                    || chat_has_foreign_owner(&tx, &remap.to_chat_id, target_from, account)?)
            {
                blocked.insert(remap.from_chat_id.clone());
            }
        }
        loop {
            let count = blocked.len();
            rejected_targets.extend(snap.chat_message_remaps.iter()
                .filter(|remap| blocked.contains(&remap.from_chat_id))
                .map(|remap| remap.to_chat_id.as_str()));
            for remap in &snap.chat_message_remaps {
                if blocked.contains(&remap.to_chat_id) || rejected_targets.contains(remap.to_chat_id.as_str()) {
                    blocked.insert(remap.from_chat_id.clone());
                }
            }
            if blocked.len() == count { break; }
        }
        if blocked.len() > original_blocked_count {
            for id in &blocked {
                tx.execute("INSERT OR IGNORE INTO blocked_chat_remaps(chat_id) VALUES (?1)", params![id])
                    .map_err(|e| e.to_string())?;
            }
        }
    }

    if !snap.replace_messages {
        for remap in &snap.chat_account_remaps {
            if blocked.contains(&remap.chat_id) { continue; }
            tx.execute(
                "UPDATE messages SET json = json_set(json, '$.accountId', ?3), content_hash = NULL WHERE chat_id = ?1 AND COALESCE(NULLIF(json_extract(json, '$.accountId'), ''), NULLIF(json_extract(json, '$.deviceId'), ''), '') IN ('', ?2)",
                params![remap.chat_id, remap.from_account_id, remap.to_account_id],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE chats SET json = json_set(json, '$.accountId', ?3) WHERE id = ?1 AND COALESCE(NULLIF(json_extract(json, '$.accountId'), ''), NULLIF(json_extract(json, '$.phoneId'), ''), '') IN ('', ?2)",
                params![remap.chat_id, remap.from_account_id, remap.to_account_id],
            ).map_err(|e| e.to_string())?;
        }
    }

    for remap in &snap.chat_message_remaps {
        let target = snap
            .chats
            .iter()
            .find(|chat| chat["id"].as_str() == Some(&remap.to_chat_id))
            .ok_or("历史迁移缺少目标会话")?;
        let owner = target["accountId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| target["phoneId"].as_str())
            .unwrap_or("");
        if remap.from_chat_id.is_empty()
            || remap.account_id.is_empty()
            || remap.from_chat_id == remap.to_chat_id
            || target["contactId"].as_str() != Some(&remap.contact_id)
            || owner != remap.account_id
        {
            return Err("历史迁移会话归属不匹配".into());
        }
        if blocked.contains(&remap.from_chat_id) { continue; }
        // Check again because another repair or merge can have changed the source.
        if chat_has_foreign_owner(&tx, &remap.from_chat_id, &remap.account_id, &remap.account_id)? {
            return Err("聊天归属在同一批迁移中变化".into());
        }
        tx.execute(
            "UPDATE messages SET chat_id = ?2, json = json_set(json, '$.chatId', ?2, '$.contactId', ?3), content_hash = NULL WHERE chat_id = ?1",
            params![remap.from_chat_id, remap.to_chat_id, remap.contact_id],
        ).map_err(|e| e.to_string())?;
    }

    // Keep original rows even when a stale full snapshot has already removed them in memory.
    let mut original_chats = HashMap::<String, String>::new();
    let mut original_contacts = HashMap::<String, String>::new();
    let mut original_owners = HashMap::<String, String>::new();
    for id in blocked.iter().map(String::as_str).chain(rejected_targets.iter().copied()) {
        let original: Option<(String, Option<String>, String)> = tx.query_row(
            "SELECT json, json_extract(json, '$.contactId'), COALESCE(NULLIF(json_extract(json, '$.accountId'), ''), NULLIF(json_extract(json, '$.phoneId'), ''), '') FROM chats WHERE id = ?1",
            params![id],
            |row| Ok((read_json_text(row, 0)?, row.get(1)?, row.get(2)?)),
        ).optional().map_err(|e| e.to_string())?;
        if let Some((json, contact_id, owner)) = original {
            original_chats.insert(id.to_string(), json);
            if blocked.contains(id) {
                original_owners.insert(id.to_string(), owner);
                if let Some(contact_id) = contact_id {
                    let json = tx.query_row("SELECT json FROM contacts WHERE id = ?1", params![contact_id],
                        |row| read_json_text(row, 0)).optional().map_err(|e| e.to_string())?;
                    if let Some(json) = json { original_contacts.insert(contact_id, json); }
                }
            }
        }
    }

    // phones / contacts / chats / follow_ups：仅写变更 + 删缺失
    if dirty.phones {
        let mut phone_rows = Vec::with_capacity(snap.phones.len());
        for p in &snap.phones {
            let id = id_of(p).ok_or("phone missing id")?;
            let j = serde_json::to_string(p).map_err(|e| e.to_string())?;
            phone_rows.push((id, j));
        }
        let (w, s, d) = upsert_json_table(&tx, "phones", &phone_rows, None)?;
        total_written += w;
        total_skipped += s;
        total_deleted += d;
    }

    if dirty.contacts {
        let mut contact_rows = Vec::with_capacity(snap.contacts.len());
        let mut contact_deletes = row_deltas.and_then(|delta| delta.contacts.clone());
        if let Some(ids) = &mut contact_deletes {
            ids.retain(|id| !original_contacts.contains_key(id));
        }
        for c in &snap.contacts {
            let id = id_of(c).ok_or("contact missing id")?;
            original_contacts.remove(&id);
            let j = serde_json::to_string(c).map_err(|e| e.to_string())?;
            contact_rows.push((id, j));
        }
        contact_rows.extend(original_contacts);
        let (w, s, d) = upsert_json_table(
            &tx,
            "contacts",
            &contact_rows,
            contact_deletes.as_deref(),
        )?;
        total_written += w;
        total_skipped += s;
        total_deleted += d;
    }

    if dirty.chats {
        let mut chat_rows = Vec::with_capacity(snap.chats.len());
        for c in &snap.chats {
            let id = id_of(c).ok_or("chat missing id")?;
            if blocked.contains(&id) || rejected_targets.contains(id.as_str()) { continue; }
            let j = serde_json::to_string(c).map_err(|e| e.to_string())?;
            chat_rows.push((id, j));
        }
        chat_rows.extend(original_chats);
        let chat_deletes = row_deltas.and_then(|delta| delta.chats.as_ref())
            .map(|ids| ids.iter().filter(|id| !blocked.contains(*id) && !rejected_targets.contains(id.as_str())).cloned().collect::<Vec<_>>());
        let (w, s, d) = upsert_json_table(
            &tx,
            "chats",
            &chat_rows,
            chat_deletes.as_deref(),
        )?;
        total_written += w;
        total_skipped += s;
        total_deleted += d;
    }

    // messages：内存可能只有「最近 N 条」，绝不能 DELETE 快照外 id。
    // 用 content_hash 在 SQL 侧判断未变，禁止全表 SELECT json。
    if dirty.messages {
        let mut has_fts = fts_available(&tx);
        let mut protected_message = if blocked.is_empty() { None } else {
            Some(tx.prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM messages m JOIN blocked_chat_remaps b ON b.chat_id = m.chat_id WHERE m.id = ?1)"
            ).map_err(|e| e.to_string())?)
        };
        for m in &snap.messages {
            let id = id_of(m).ok_or("message missing id")?;
            let chat_id = m.get("chatId").and_then(|x| x.as_str()).unwrap_or("");
            if let Some(stmt) = &mut protected_message {
                let owner = m["accountId"].as_str().filter(|id| !id.is_empty())
                    .or_else(|| m["deviceId"].as_str()).unwrap_or("");
                if (blocked.contains(chat_id) && (owner.is_empty() || original_owners.get(chat_id).map(String::as_str) != Some(owner)))
                    || stmt.query_row(params![id], |row| row.get::<_, bool>(0)).map_err(|e| e.to_string())?
                {
                    continue;
                }
            }
            let sent_at = m.get("sentAt").and_then(|x| x.as_str()).unwrap_or("");
            let mut message = m.clone();
            if !snap.replace_messages && m.get("direction").and_then(Value::as_str) == Some("out") {
                let existing: Option<String> = tx
                    .query_row(
                        "SELECT json FROM messages WHERE id = ?1",
                        params![id],
                        |r| read_json_text(r, 0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if let Some(old) = existing.and_then(|json| serde_json::from_str::<Value>(&json).ok()) {
                    let old_id = old["waMessageId"].as_str().or(old["waKey"]["id"].as_str());
                    let new_id = m["waMessageId"].as_str().or(m["waKey"]["id"].as_str());
                    let same_attempt = old_id == new_id && old["accountId"] == m["accountId"] && old["deviceId"] == m["deviceId"];
                    let verified_rank = ack_rank(old["waReceiptStatus"].as_str().unwrap_or(""));
                    let incoming_rank = ack_rank(m["waReceiptStatus"].as_str().unwrap_or(""));
                    if same_attempt && (verified_rank > incoming_rank ||
                        (old["waSendRejected"].as_bool() == Some(true) && incoming_rank == 0)) {
                        for field in ["deliveryStatus", "waReceiptStatus", "waSendRejected", "lastError", "deliveryUncertain", "nextAttemptAt"] {
                            if let Some(value) = old.get(field) {
                                message[field] = value.clone();
                            } else if let Some(fields) = message.as_object_mut() {
                                fields.remove(field);
                            }
                        }
                    } else if same_attempt && m["waSendRejected"].as_bool() != Some(true)
                        && ack_rank(old["deliveryStatus"].as_str().unwrap_or("")) > ack_rank(m["deliveryStatus"].as_str().unwrap_or("")) {
                        message["deliveryStatus"] = old["deliveryStatus"].clone();
                    }
                }
            }
            let j = serde_json::to_string(&message).map_err(|e| e.to_string())?;
            let hash = content_hash(&j);
            let body = m.get("body").and_then(Value::as_str).unwrap_or("");
            let caption = m.get("mediaCaption").and_then(Value::as_str).unwrap_or("");
            let filename = m.get("mediaFileName").and_then(Value::as_str).unwrap_or("");
            let previous_search: Option<bool> = if has_fts {
                tx.query_row(
                    "SELECT COALESCE(json_extract(json, '$.body'), '') = ?2 AND COALESCE(json_extract(json, '$.mediaCaption'), '') = ?3 AND COALESCE(json_extract(json, '$.mediaFileName'), '') = ?4 FROM messages WHERE id = ?1",
                    params![id, body, caption, filename], |row| row.get(0),
                ).optional().map_err(|e| e.to_string())?
            } else { None };
            let n = tx
                .execute(
                    r#"
                INSERT INTO messages(id, chat_id, sent_at, json, content_hash)
                VALUES (?1, ?2, ?3, ?4, ?5)
                ON CONFLICT(id) DO UPDATE SET
                  chat_id = excluded.chat_id,
                  sent_at = excluded.sent_at,
                  json = excluded.json,
                  content_hash = excluded.content_hash
                WHERE messages.content_hash IS NOT excluded.content_hash
                   OR messages.content_hash IS NULL
                   OR messages.chat_id IS NOT excluded.chat_id
                   OR messages.sent_at IS NOT excluded.sent_at
                "#,
                    params![id, chat_id, sent_at, j, hash],
                )
                .map_err(|e| e.to_string())?;
            if n > 0 {
                total_written += 1;
                if has_fts && previous_search != Some(true) {
                    if let Err(error) = upsert_message_fts(
                        &tx,
                        &id,
                        body,
                        caption,
                        filename,
                    ) {
                        drop_fts(&tx)
                            .map_err(|e| e.to_string())?;
                        has_fts = false;
                        tracing::warn!(%error, "sqlite FTS5 write failed; search keeps LIKE fallback");
                    }
                }
            } else {
                total_skipped += 1;
            }
        }
        for id in &snap.deleted_message_ids {
            if let Some(stmt) = &mut protected_message {
                if stmt.query_row(params![id], |row| row.get::<_, bool>(0)).map_err(|e| e.to_string())? { continue; }
            }
            total_deleted += tx
                .execute("DELETE FROM messages WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            if has_fts {
                if let Err(error) = tx.execute("DELETE FROM messages_fts_keys WHERE id = ?1", params![id]) {
                    drop_fts(&tx).map_err(|e| e.to_string())?;
                    has_fts = false;
                    tracing::warn!(%error, "sqlite FTS5 delete failed; search keeps LIKE fallback");
                }
            }
        }
        if snap.replace_messages {
            tx.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS _keep_messages(id TEXT PRIMARY KEY NOT NULL); DELETE FROM _keep_messages;",
        )
        .map_err(|e| e.to_string())?;
            for message in &snap.messages {
                if let Some(id) = id_of(message) {
                    tx.execute(
                        "INSERT OR IGNORE INTO _keep_messages(id) VALUES (?1)",
                        params![id],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
            let removed = tx
                .execute(
                    "DELETE FROM messages WHERE id NOT IN (SELECT id FROM _keep_messages)",
                    [],
                )
                .map_err(|e| e.to_string())?;
            total_deleted += removed;
            if has_fts && removed > 0 {
                tx.execute(
                    "DELETE FROM messages_fts_keys WHERE id NOT IN (SELECT id FROM messages)",
                    [],
                ).map_err(|e| e.to_string())?;
            }
        }
        // 已删除的会话：清掉其磁盘消息（chats 表已按快照同步）
        // 仅当 chats 也在本轮写入时做，避免 dirty.messages-only 误删
        if dirty.chats && row_deltas.and_then(|delta| delta.chats.as_ref()).is_none() {
            let removed = tx
            .execute(
                "DELETE FROM messages WHERE chat_id IS NOT NULL AND chat_id != '' AND chat_id NOT IN (SELECT id FROM chats) AND chat_id NOT IN (SELECT chat_id FROM blocked_chat_remaps)",
                [],
            )
            .map_err(|e| e.to_string())?;
            total_deleted += removed;
            if has_fts && removed > 0 {
                tx.execute(
                    "DELETE FROM messages_fts_keys WHERE id NOT IN (SELECT id FROM messages)",
                    [],
                ).map_err(|e| e.to_string())?;
            }
        }
    } // end dirty.messages

    if dirty.chats {
        if let Some(ids) = row_deltas.and_then(|delta| delta.chats.as_ref()) {
            let has_fts = fts_available(&tx);
            for id in ids {
                if blocked.contains(id) || rejected_targets.contains(id.as_str()) { continue; }
                if has_fts {
                    tx.execute("DELETE FROM messages_fts_keys WHERE id IN (SELECT id FROM messages WHERE chat_id = ?1)", params![id]).map_err(|e| e.to_string())?;
                }
                total_deleted += tx
                    .execute("DELETE FROM messages WHERE chat_id = ?1", params![id])
                    .map_err(|e| e.to_string())?;
            }
        }
    }

    if dirty.follow_ups {
        let mut fu_rows = Vec::with_capacity(snap.follow_ups.len());
        for f in &snap.follow_ups {
            let id = id_of(f).ok_or("follow_up missing id")?;
            let j = serde_json::to_string(f).map_err(|e| e.to_string())?;
            fu_rows.push((id, j));
        }
        let (w, s, d) = upsert_json_table(&tx, "follow_ups", &fu_rows, None)?;
        total_written += w;
        total_skipped += s;
        total_deleted += d;
    }

    // activities：与 contacts 相同，SQL 侧跳过未变 json
    if dirty.activities {
        tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS _keep_activities(id TEXT PRIMARY KEY NOT NULL); DELETE FROM _keep_activities;",
    )
    .map_err(|e| e.to_string())?;
        for a in &snap.activities {
            let id = id_of(a).ok_or("activity missing id")?;
            let contact_id = a.get("contactId").and_then(|x| x.as_str()).unwrap_or("");
            let at_ts = a.get("at").and_then(|x| x.as_str()).unwrap_or("");
            let j = serde_json::to_string(a).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT OR IGNORE INTO _keep_activities(id) VALUES (?1)",
                params![id],
            )
            .map_err(|e| e.to_string())?;
            let n = tx
                .execute(
                    r#"
                INSERT INTO activities(id, contact_id, at_ts, json)
                VALUES (?1, ?2, ?3, ?4)
                ON CONFLICT(id) DO UPDATE SET
                  contact_id = excluded.contact_id,
                  at_ts = excluded.at_ts,
                  json = excluded.json
                WHERE activities.json IS NOT excluded.json
                "#,
                    params![id, contact_id, at_ts, j],
                )
                .map_err(|e| e.to_string())?;
            if n > 0 {
                total_written += 1;
            } else {
                total_skipped += 1;
            }
        }
        // 活动只在完整恢复时替换，启动仅加载最近 2000 条。
        if snap.replace_messages {
            total_deleted += tx
                .execute(
                    "DELETE FROM activities WHERE id NOT IN (SELECT id FROM _keep_activities)",
                    [],
                )
                .map_err(|e| e.to_string())?;
        }
    } // end dirty.activities

    // settings / broadcastCampaigns
    if dirty.settings || dirty.broadcast_campaigns {
        // settings：仅当战役自身标记为脏时才用顶层 broadcast_campaigns 覆盖
        // __broadcastCampaigns。否则（如只改一个设置项的防抖保存）保留前端
        // 嵌入在 settings 里的现有战役——delta 保存的顶层空数组不得清库。
        let mut settings_value = snap.settings.clone();
        if let Some(obj) = settings_value.as_object_mut() {
            for key in [
                "openaiKey",
                "groqKey",
                "geminiKey",
                "deepseekKey",
                "qwenKey",
                "zhipuKey",
                "openrouterKey",
                "customAiKey",
                "transcriptionApiKey",
                "bridgeToken",
            ] {
                obj.remove(key);
            }
            if dirty.broadcast_campaigns {
                obj.insert(
                    "__broadcastCampaigns".into(),
                    Value::Array(snap.broadcast_campaigns.clone()),
                );
            }
        }
        let settings_json = serde_json::to_string(&settings_value).map_err(|e| e.to_string())?;
        let prev_settings: Option<String> = tx
            .query_row("SELECT value FROM settings WHERE key = 'app'", [], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        if prev_settings.as_deref() != Some(settings_json.as_str()) {
            tx.execute(
                "INSERT OR REPLACE INTO settings(key, value) VALUES ('app', ?1)",
                params![settings_json],
            )
            .map_err(|e| e.to_string())?;
            total_written += 1;
        } else {
            total_skipped += 1;
        }
    } // end dirty.settings

    if let Some(drafts_json) = drafts_json {
        let previous: Option<String> = tx
            .query_row(
                "SELECT value FROM settings WHERE key = 'chat_drafts'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if previous.as_deref() != Some(drafts_json.as_str()) {
            tx.execute(
                "INSERT OR REPLACE INTO settings(key, value) VALUES ('chat_drafts', ?1)",
                params![drafts_json],
            )
            .map_err(|e| e.to_string())?;
            total_written += 1;
        } else {
            total_skipped += 1;
        }
    }

    // 仅有真实写入时才戳 last_saved_at，便于观察「空转保存」
    if total_written > 0 || total_deleted > 0 {
        tx.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('last_saved_at', ?1)",
            params![chrono::Utc::now().to_rfc3339()],
        )
        .map_err(|e| e.to_string())?;
    }

    tx.commit().map_err(|e| e.to_string())?;
    tracing::debug!(
        written = total_written,
        skipped = total_skipped,
        deleted = total_deleted,
        "db save_snapshot delta"
    );
    Ok(())
}

const CHAT_DRAFTS_MAX_ENTRIES: usize = 1000;
const CHAT_DRAFT_MAX_UTF16: usize = 65_536;
const CHAT_DRAFTS_MAX_BYTES: usize = 2 * 1024 * 1024;

fn serialize_chat_drafts(drafts: &serde_json::Map<String, Value>) -> Result<String, String> {
    if drafts.len() > CHAT_DRAFTS_MAX_ENTRIES {
        return Err("chat drafts exceed 1000 entries".into());
    }
    let mut raw_bytes = 0usize;
    for (chat_id, value) in drafts {
        let text = value.as_str().ok_or("chat draft must be a string")?;
        if text.encode_utf16().take(CHAT_DRAFT_MAX_UTF16 + 1).count() > CHAT_DRAFT_MAX_UTF16 {
            return Err("chat draft exceeds 65536 characters".into());
        }
        raw_bytes = raw_bytes
            .saturating_add(chat_id.len())
            .saturating_add(text.len());
        if raw_bytes > CHAT_DRAFTS_MAX_BYTES {
            return Err("chat drafts exceed 2 MiB".into());
        }
    }
    let json = serde_json::to_string(drafts).map_err(|e| e.to_string())?;
    if json.len() > CHAT_DRAFTS_MAX_BYTES {
        return Err("chat drafts exceed 2 MiB".into());
    }
    Ok(json)
}

/// 冷历史：按会话倒序分页（sent_at DESC, id DESC）。before_sent_at 为空 = 取最新一页。
pub fn load_messages_page(
    conn: &Connection,
    chat_id: &str,
    before_sent_at: Option<&str>,
    before_id: Option<&str>,
    limit: i64,
) -> Result<Vec<Value>, String> {
    let lim = limit.clamp(1, 500);
    let mut out = Vec::new();
    if let (Some(bs), Some(bid)) = (before_sent_at, before_id) {
        if !bs.is_empty() && !bid.is_empty() {
            let mut stmt = conn
                .prepare(
                    r#"
                    SELECT json FROM messages
                    WHERE chat_id = ?1
                      AND (
                        sent_at < ?2
                        OR (sent_at = ?2 AND id < ?3)
                      )
                    ORDER BY sent_at DESC, id DESC
                    LIMIT ?4
                    "#,
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![chat_id, bs, bid, lim], |row| {
                    let j = read_json_text(row, 0)?;
                    Ok(j)
                })
                .map_err(|e| e.to_string())?;
            for r in rows {
                let j = r.map_err(|e| e.to_string())?;
                out.push(serde_json::from_str(&j).map_err(|e| e.to_string())?);
            }
            out.reverse();
            return Ok(out);
        }
    }
    let mut stmt = conn
        .prepare(
            r#"
            SELECT json FROM messages
            WHERE chat_id = ?1
            ORDER BY sent_at DESC, id DESC
            LIMIT ?2
            "#,
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![chat_id, lim], |row| {
            let j = read_json_text(row, 0)?;
            Ok(j)
        })
        .map_err(|e| e.to_string())?;
    for r in rows {
        let j = r.map_err(|e| e.to_string())?;
        out.push(serde_json::from_str(&j).map_err(|e| e.to_string())?);
    }
    out.reverse();
    Ok(out)
}

pub fn latest_outgoing_message(conn: &Connection, chat_id: &str) -> Result<Option<Value>, String> {
    let json = conn
        .query_row(
            "SELECT json FROM messages WHERE chat_id = ?1
             AND json_extract(json, '$.direction') = 'out'
             AND COALESCE(json_extract(json, '$.mediaType'), '') <> 'system'
             ORDER BY julianday(sent_at) DESC, id DESC LIMIT 1",
            [chat_id],
            |row| read_json_text(row, 0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    json.map(|value| serde_json::from_str(&value).map_err(|error| error.to_string()))
        .transpose()
}

pub fn count_messages_for_chat(conn: &Connection, chat_id: &str) -> Result<i64, String> {
    conn.query_row(
        "SELECT COUNT(*) FROM messages WHERE chat_id = ?1",
        params![chat_id],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

/// Only return IDs, without loading message bodies or media across IPC.
pub fn chats_with_inbound(conn: &Connection, chat_ids: &[String]) -> Result<Vec<String>, String> {
    if chat_ids.len() > 50_000
        || chat_ids.iter().any(|id| id.is_empty() || id.len() > 1000)
        || chat_ids.iter().map(String::len).sum::<usize>() > 8 * 1024 * 1024
    {
        return Err("Invalid history query size".into());
    }
    let mut stmt = conn.prepare(r#"
        SELECT EXISTS (
            SELECT 1 FROM messages m
            WHERE m.chat_id = c.id AND json_extract(m.json, '$.direction') = 'in'
              AND COALESCE(json_extract(m.json, '$.mediaType'), '') != 'system'
              AND COALESCE(json_extract(m.json, '$.systemKind'), '') = ''
              AND (COALESCE(NULLIF(json_extract(m.json, '$.accountId'), ''), NULLIF(json_extract(m.json, '$.deviceId'), ''), '') = ''
                   OR COALESCE(NULLIF(json_extract(c.json, '$.accountId'), ''), NULLIF(json_extract(c.json, '$.phoneId'), ''), '') = ''
                   OR COALESCE(NULLIF(json_extract(m.json, '$.accountId'), ''), NULLIF(json_extract(m.json, '$.deviceId'), ''), '') =
                      COALESCE(NULLIF(json_extract(c.json, '$.accountId'), ''), NULLIF(json_extract(c.json, '$.phoneId'), ''), ''))
        ) FROM chats c WHERE c.id = ?1
    "#).map_err(|e| e.to_string())?;
    let mut replied = Vec::new();
    let mut seen = HashSet::new();
    for id in chat_ids {
        if seen.insert(id)
            && stmt
                .query_row(params![id], |row| row.get::<_, bool>(0))
                .map_err(|e| e.to_string())?
        {
            replied.push(id.clone());
        }
    }
    Ok(replied)
}

pub fn latest_conversation_by_chat(conn: &Connection, chat_ids: &[String]) -> Result<Vec<(String, String)>, String> {
    if chat_ids.len() > 50_000 || chat_ids.iter().any(|id| id.is_empty() || id.len() > 1000)
        || chat_ids.iter().map(String::len).sum::<usize>() > 8 * 1024 * 1024 {
        return Err("Invalid history query size".into());
    }
    let mut stmt = conn.prepare(r#"
        SELECT (
            SELECT m.sent_at FROM messages m WHERE m.chat_id = c.id
              AND julianday(m.sent_at) IS NOT NULL AND COALESCE(json_extract(m.json, '$.mediaType'), '') != 'system'
              AND ((json_extract(m.json, '$.direction') = 'in' AND COALESCE(json_extract(m.json, '$.systemKind'), '') = '')
                OR (json_extract(m.json, '$.direction') = 'out'
                  AND COALESCE(json_extract(m.json, '$.deliveryStatus'), '') IN ('','sent','server','delivered','read','played')
                  AND COALESCE(json_extract(m.json, '$.deliveryUncertain'), 0) = 0))
              AND (COALESCE(NULLIF(json_extract(m.json, '$.accountId'), ''), NULLIF(json_extract(m.json, '$.deviceId'), ''), '') = ''
                OR COALESCE(NULLIF(json_extract(c.json, '$.accountId'), ''), NULLIF(json_extract(c.json, '$.phoneId'), ''), '') = ''
                OR COALESCE(NULLIF(json_extract(m.json, '$.accountId'), ''), NULLIF(json_extract(m.json, '$.deviceId'), ''), '') =
                   COALESCE(NULLIF(json_extract(c.json, '$.accountId'), ''), NULLIF(json_extract(c.json, '$.phoneId'), ''), ''))
            ORDER BY julianday(m.sent_at) DESC LIMIT 1
        ) FROM chats c WHERE c.id = ?1
    "#).map_err(|e| e.to_string())?;
    let mut latest = Vec::new();
    for id in chat_ids.iter().collect::<HashSet<_>>() {
        if let Some(at) = stmt.query_row(params![id], |row| row.get::<_, Option<String>>(0)).map_err(|e| e.to_string())? {
            latest.push((id.clone(), at));
        }
    }
    Ok(latest)
}

/// 全局消息搜索（磁盘冷历史 + 已落盘近期）。pattern 为小写子串。
pub fn search_messages(conn: &Connection, query: &str, limit: i64) -> Result<Vec<Value>, String> {
    let q_raw = query.trim();
    if q_raw.is_empty() || q_raw.chars().count() < 2 {
        return Ok(vec![]);
    }
    let lim = limit.clamp(1, 80);

    // 优先 FTS5（大库）；不可用则 LIKE 回退
    if fts_available(conn) && !query_has_cjk(q_raw) {
        // FTS5 查询：转义 " 并包一层短语/前缀宽松匹配
        let safe = q_raw.replace('"', "\"\"");
        let match_q = format!("\"{}\"", safe);
        if let Ok(mut stmt) = conn.prepare(
            r#"
            SELECT m.json FROM messages_fts f
            JOIN messages m ON m.id = f.id
            WHERE messages_fts MATCH ?1
            ORDER BY COALESCE(m.sent_at, '') DESC, m.id DESC
            LIMIT ?2
            "#,
        ) {
            if let Ok(rows) = stmt.query_map(params![match_q, lim], |row| {
                let j = read_json_text(row, 0)?;
                Ok(j)
            }) {
                let mut out = Vec::new();
                let mut ok = true;
                for r in rows {
                    match r {
                        Ok(j) => match serde_json::from_str(&j) {
                            Ok(v) => out.push(v),
                            Err(_) => {
                                ok = false;
                                break;
                            }
                        },
                        Err(_) => {
                            ok = false;
                            break;
                        }
                    }
                }
                if ok {
                    return Ok(out);
                }
            }
        }
        // FTS 失败则落回 LIKE
    }

    let q = q_raw.to_lowercase();
    let like = format!(
        "%{}%",
        q.replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let mut stmt = conn
        .prepare(
            r#"
            SELECT json FROM messages
            WHERE
              lower(coalesce(json_extract(json, '$.body'), '')) LIKE ?1 ESCAPE '\'
              OR lower(coalesce(json_extract(json, '$.mediaCaption'), '')) LIKE ?1 ESCAPE '\'
              OR lower(coalesce(json_extract(json, '$.mediaFileName'), '')) LIKE ?1 ESCAPE '\'
            ORDER BY coalesce(sent_at, '') DESC, id DESC
            LIMIT ?2
            "#,
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![like, lim], |row| {
            let j = read_json_text(row, 0)?;
            Ok(j)
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        let j = r.map_err(|e| e.to_string())?;
        out.push(serde_json::from_str(&j).map_err(|e| e.to_string())?);
    }
    Ok(out)
}

pub fn get_message_by_id(conn: &Connection, id: &str) -> Result<Option<Value>, String> {
    if id.trim().is_empty() {
        return Ok(None);
    }
    let row: Option<String> = conn
        .query_row(
            "SELECT json FROM messages WHERE id = ?1 LIMIT 1",
            params![id],
            |r| read_json_text(r, 0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match row {
        Some(j) => Ok(Some(serde_json::from_str(&j).map_err(|e| e.to_string())?)),
        None => Ok(None),
    }
}

fn load_table(conn: &Connection, table: &str) -> Result<Vec<Value>, String> {
    let sql = format!("SELECT json FROM {table}");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let j = read_json_text(row, 0)?;
            Ok(j)
        })
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for r in rows {
        let j = r.map_err(|e| e.to_string())?;
        let v: Value = serde_json::from_str(&j).map_err(|e| e.to_string())?;
        out.push(v);
    }
    Ok(out)
}

pub fn refresh_chat_history_batch(conn: &Connection) -> Result<bool, String> {
    const BATCH: usize = 32;
    let dirty = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_history_summary WHERE dirty = 1)", [], |row| row.get::<_, bool>(0),
    ).map_err(|e| e.to_string())?;
    if !dirty { return Ok(false); }
    conn.prepare_cached(
            r#"
            WITH pending AS MATERIALIZED (
              SELECT s.chat_id,
                     COALESCE(NULLIF(json_extract(c.json, '$.accountId'), ''),
                              NULLIF(json_extract(c.json, '$.phoneId'), ''), '') AS owner
              FROM chat_history_summary s CROSS JOIN chats c ON c.id = s.chat_id
              WHERE s.dirty = 1 ORDER BY s.chat_id LIMIT ?1
            ), evidence AS (
              SELECT p.chat_id, p.owner, m.sent_at,
                     json_extract(m.json, '$.direction') AS direction,
                     COALESCE(json_extract(m.json, '$.mediaType'), '') AS media,
                     COALESCE(json_extract(m.json, '$.systemKind'), '') AS kind,
                     COALESCE(json_extract(m.json, '$.deliveryStatus'), 'sent') AS delivery,
                     COALESCE(json_extract(m.json, '$.deliveryUncertain'), 0) AS uncertain,
                     COALESCE(NULLIF(json_extract(m.json, '$.accountId'), ''),
                              NULLIF(json_extract(m.json, '$.deviceId'), ''), '') AS sender
              FROM pending p LEFT JOIN messages m INDEXED BY idx_messages_history_facts ON m.chat_id = p.chat_id
            ), activity AS (
              SELECT *, owner != '' AND sender NOT IN ('', owner) AS foreign_owner,
                     (kind = '' OR (kind IN ('broadcast_campaign', 'scheduled_plan') AND direction = 'out' AND uncertain = 0
                        AND delivery IN ('sent', 'server', 'delivered', 'read', 'played'))) AS conversation,
                     chat_id != '' AND media != 'system' AND direction IN ('in', 'out')
                       AND (direction = 'in' OR delivery NOT IN ('pending', 'queued', 'failed')) AS eligible
              FROM evidence
            )
            INSERT OR REPLACE INTO chat_history_summary(chat_id, dirty, foreign_owner, has_outgoing, has_history, latest, first)
            SELECT chat_id, 0, MAX(foreign_owner),
                   MAX(CASE WHEN eligible AND NOT foreign_owner AND conversation AND direction = 'out' THEN 1 ELSE 0 END),
                   MAX(CASE WHEN eligible AND NOT foreign_owner AND conversation THEN 1 ELSE 0 END),
                   MAX(CASE WHEN eligible AND direction = 'out' AND uncertain = 0
                             AND delivery IN ('sent', 'server', 'delivered', 'read', 'played')
                            THEN strftime('%Y-%m-%dT%H:%M:%fZ', sent_at) || '|' ||
                                 CASE WHEN sender != '' THEN sender ELSE owner END END),
                   MIN(CASE WHEN eligible AND NOT foreign_owner
                             AND (kind = '' OR direction = 'out')
                             AND (direction = 'in' OR (uncertain = 0 AND delivery != 'local'))
                            THEN strftime('%Y-%m-%dT%H:%M:%fZ', sent_at) ||
                                 CASE WHEN direction = 'out' THEN '|0' ELSE '|1' END END)
            FROM activity
            GROUP BY chat_id
            "#,
    ).and_then(|mut statement| statement.execute([BATCH as i64]))
        .map(|updated| updated == BATCH).map_err(|e| e.to_string())
}

fn load_chats_with_history(conn: &Connection) -> Result<Vec<Value>, String> {
    while refresh_chat_history_batch(conn)? {}
    let mut chats = load_table(conn, "chats")?;
    let mut blocked = blocked_chat_remap_ids(conn)?;
    let mut stmt = conn.prepare(
        "SELECT chat_id, foreign_owner, has_outgoing, has_history, latest, first FROM chat_history_summary"
    ).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, bool>(1)?,
                row.get::<_, bool>(2)?,
                row.get::<_, bool>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut outgoing_chat_ids = HashSet::new();
    let mut active_chat_ids = HashSet::new();
    let mut last_successful = HashMap::new();
    let mut first_conversation = HashMap::new();
    for row in rows {
        let (id, foreign_owner, outgoing, active, latest, first) = row.map_err(|e| e.to_string())?;
        if foreign_owner {
            blocked.insert(id.clone());
        }
        if outgoing {
            outgoing_chat_ids.insert(id.clone());
        }
        if active {
            active_chat_ids.insert(id.clone());
        }
        if let Some((at, account)) = latest.as_deref().and_then(|value| value.split_once('|')) {
            last_successful.insert(id.clone(), serde_json::json!({"at": at, "accountId": account}));
        }
        if let Some((at, direction)) = first.as_deref().and_then(|value| value.split_once('|')) {
            first_conversation.insert(id, serde_json::json!({"at": at, "direction": if direction == "0" { "out" } else { "in" }}));
        }
    }
    let mut preview_receipts = conn.prepare_cached(SIDEBAR_TAIL_SQL).map_err(|e| e.to_string())?;
    for chat in &mut chats {
        let Some(object) = chat.as_object_mut() else {
            continue;
        };
        object.remove("lastMessageReceipt");
        if object.get("lastMessageDirection").and_then(Value::as_str) == Some("out") {
            let id = object.get("id").and_then(Value::as_str).unwrap_or("");
            let preview_updated_at = object.get("updatedAt").and_then(Value::as_str).unwrap_or("");
            let owner = object.get("accountId").and_then(Value::as_str).filter(|value| !value.is_empty())
                .or_else(|| object.get("phoneId").and_then(Value::as_str));
            let body = object.get("lastMessage").and_then(Value::as_str);
            if let (Some(owner), Some(preview_body)) = (owner, body) {
                let receipt = preview_receipts.query_row(params![id, owner], |row| Ok((
                    row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))).optional().map_err(|e| e.to_string())?;
                if let Some((id, Some(sent_at), Some(body), direction, Some(status))) = receipt {
                    if direction == "out" {
                        object.insert("lastMessageReceipt".into(), serde_json::json!({
                            "messageId": id, "sentAt": sent_at, "body": body, "status": status,
                            "previewUpdatedAt": preview_updated_at, "previewBody": preview_body,
                        }));
                    }
                }
            }
        }
        if object.get("id").and_then(Value::as_str).is_some_and(|id| blocked.contains(id)) {
            object.insert("historyRemapBlocked".into(), Value::Bool(true));
        } else {
            object.remove("historyRemapBlocked");
        }
        let has_outgoing = object
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| outgoing_chat_ids.contains(id));
        if has_outgoing {
            object.insert("hasOutgoingHistory".into(), Value::Bool(true));
        }
        let has_history = object
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| active_chat_ids.contains(id));
        object.insert("hasMessageHistory".into(), Value::Bool(has_history));
        if let Some(first) = object.get("id").and_then(Value::as_str)
            .and_then(|id| first_conversation.get(id)) {
            let previous = object.get("firstConversationMessage");
            let old_at = previous.and_then(|value| value["at"].as_str())
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
            let new_at = first["at"].as_str()
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
            if old_at.is_none() || new_at < old_at || new_at == old_at && first["direction"] == "out" {
                object.insert("firstConversationMessage".into(), first.clone());
            }
        }
        let latest = object
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| last_successful.get(id))
            .cloned();
        if let Some(latest) = latest {
            object.insert("lastSuccessfulOutgoing".into(), latest);
        } else {
            object.remove("lastSuccessfulOutgoing");
        }
    }
    Ok(chats)
}

/// 最近历史和待执行任务需要的消息；普通冷历史仍按需分页。
const BOOT_MESSAGES_CAP: i64 = 2_000;
const BOOT_ACTIVITIES_CAP: i64 = 2_000;

fn load_messages_boot(conn: &Connection) -> Result<Vec<Value>, String> {
    let total: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
        .unwrap_or(0);
    if total <= BOOT_MESSAGES_CAP {
        return load_table(conn, "messages");
    }
    let mut stmt = conn
        .prepare(&format!(
            r#"
            WITH follow_up_chats AS MATERIALIZED (
                SELECT reply.chat_id,
                       COALESCE(NULLIF(json_extract(reply.json, '$.aiAutoFollowUpRootId'), ''),
                                NULLIF(json_extract(reply.json, '$.aiReplyInboundId'), '')) AS root_id
                FROM settings AS config
                CROSS JOIN messages AS reply INDEXED BY idx_messages_auto_reply
                WHERE config.key = 'app'
                  AND json_extract(config.value, '$.aiAutoFollowUpEnabled') = 1
                  AND COALESCE(json_extract(reply.json, '$.systemKind'), '') = 'ai_auto_reply'
                  AND json_extract(reply.json, '$.direction') = 'out'
                  AND COALESCE(json_extract(reply.json, '$.aiAutoFollowUpCancelled'), 0) = 0
                  AND (
                      (json_extract(reply.json, '$.deliveryStatus') IN ('sent', 'server', 'delivered', 'read', 'played')
                       AND json_extract(reply.json, '$.aiAutoFollowUpSentAt') >= json_extract(config.value, '$.aiAutoFollowUpEnabledAt')
                       AND EXISTS (
                           SELECT 1 FROM json_each(config.value, '$.aiAutoFollowUpDelaysMinutes') AS delay
                           WHERE delay.key = COALESCE(json_extract(reply.json, '$.aiAutoFollowUpStep'), 0) AND delay.value > 0
                       ))
                      OR (json_extract(reply.json, '$.aiAutoFollowUpStep') > 0 AND (
                          json_extract(reply.json, '$.deliveryStatus') IN ('queued', 'pending')
                          OR (json_extract(reply.json, '$.deliveryStatus') = 'failed'
                              AND COALESCE(json_extract(reply.json, '$.nextAttemptAt'), '') != '')
                      ))
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM messages AS newer WHERE newer.chat_id = reply.chat_id
                        AND (newer.sent_at, newer.id) > (reply.sent_at, reply.id)
                  )
            )
            SELECT json FROM messages
            WHERE id IN (
                SELECT id FROM (
                    SELECT id FROM messages
                    ORDER BY sent_at DESC, id DESC LIMIT ?1
                )
                UNION
                SELECT id FROM messages INDEXED BY idx_messages_boot_outbox WHERE {BOOT_OUTBOX_FILTER}
                UNION
                SELECT json_extract(task.value, '$.messageId')
                FROM settings, json_each(settings.value, '$.scheduledMessages') AS task
                WHERE settings.key = 'app' AND json_extract(task.value, '$.status') = 'queued'
                UNION
                SELECT json_extract(item.value, '$.messageId')
                FROM settings, json_each(settings.value, '$.__broadcastCampaigns') AS campaign,
                     json_each(campaign.value, '$.items') AS item
                LEFT JOIN messages AS receipt ON receipt.id = json_extract(item.value, '$.messageId')
                WHERE settings.key = 'app' AND (json_extract(item.value, '$.status') != 'sent'
                    OR json_extract(receipt.json, '$.waSendRejected') = 1)
                UNION
                SELECT json_extract(item.value, '$.messageId')
                FROM settings, json_each(settings.value, '$.scheduledPlans') AS plan,
                     json_each(plan.value, '$.items') AS item
                LEFT JOIN messages AS receipt ON receipt.id = json_extract(item.value, '$.messageId')
                WHERE settings.key = 'app' AND (json_extract(item.value, '$.status') IN ('sending', 'failed', 'unknown')
                    OR json_extract(receipt.json, '$.waSendRejected') = 1)
                UNION
                SELECT receipt.id
                FROM settings, json_each(settings.value, '$.scheduledPlans') AS plan,
                     json_each(plan.value, '$.items') AS item, json_each(item.value, '$.messageIds') AS step
                JOIN messages AS receipt ON receipt.id = step.value
                WHERE settings.key = 'app' AND json_extract(receipt.json, '$.waSendRejected') = 1
                UNION
                SELECT chain.id FROM follow_up_chats AS active
                JOIN messages AS chain ON chain.chat_id = active.chat_id
                WHERE chain.id = active.root_id OR (
                    COALESCE(json_extract(chain.json, '$.systemKind'), '') = 'ai_auto_reply'
                    AND COALESCE(NULLIF(json_extract(chain.json, '$.aiAutoFollowUpRootId'), ''),
                                 NULLIF(json_extract(chain.json, '$.aiReplyInboundId'), '')) = active.root_id
                )
                UNION
                SELECT recent.id FROM follow_up_chats AS active
                CROSS JOIN messages AS recent ON recent.id IN (
                    SELECT tail.id FROM messages AS tail WHERE tail.chat_id = active.chat_id
                    ORDER BY tail.sent_at DESC, tail.id DESC LIMIT 361
                )
                WHERE active.root_id IS NOT NULL
                UNION
                SELECT (
                    SELECT inbound.id FROM messages AS inbound INDEXED BY idx_messages_history_facts
                    WHERE inbound.chat_id = active.chat_id AND json_extract(inbound.json, '$.direction') = 'in'
                    ORDER BY inbound.sent_at DESC, inbound.id DESC LIMIT 1
                ) FROM follow_up_chats AS active WHERE active.root_id IS NOT NULL
            )
            ORDER BY COALESCE(sent_at, '') DESC, id DESC
            "#,
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![BOOT_MESSAGES_CAP], |row| {
            let j = read_json_text(row, 0)?;
            Ok(j)
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        let j = r.map_err(|e| e.to_string())?;
        out.push(serde_json::from_str(&j).map_err(|e| e.to_string())?);
    }
    // 时间正序，方便前端 hydrate
    out.reverse();
    tracing::info!(total, loaded = out.len(), "boot messages capped");
    Ok(out)
}

fn load_activities_boot(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare("SELECT json FROM activities ORDER BY COALESCE(at_ts, '') DESC, id DESC LIMIT ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![BOOT_ACTIVITIES_CAP], |row| {
            let j = read_json_text(row, 0)?;
            Ok(j)
        })
        .map_err(|e| e.to_string())?;
    rows.map(|row| {
        let json = row.map_err(|e| e.to_string())?;
        serde_json::from_str(&json).map_err(|e| e.to_string())
    })
    .collect()
}

pub fn load_snapshot(conn: &Connection) -> Result<Option<AppSnapshot>, String> {
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM contacts", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if count == 0 {
        // empty db
        let settings_row: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key = 'app'", [], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        if settings_row.is_none() {
            return Ok(None);
        }
    }

    let settings_str: String = conn
        .query_row("SELECT value FROM settings WHERE key = 'app'", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| "{}".into());

    let mut settings: Value =
        serde_json::from_str(&settings_str).unwrap_or(Value::Object(Default::default()));

    let drafts_str: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'chat_drafts'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let draft_reply_by_chat_id = match drafts_str {
        Some(json) => {
            if json.len() > CHAT_DRAFTS_MAX_BYTES {
                return Err("chat drafts exceed 2 MiB".into());
            }
            let drafts = serde_json::from_str(&json).map_err(|e| format!("chat drafts: {e}"))?;
            serialize_chat_drafts(&drafts)?;
            drafts
        }
        None => Default::default(),
    };

    // 群发战役：存于 settings.__broadcastCampaigns（前端 toRust 双写），读出到顶层字段
    let broadcast_campaigns = settings
        .as_object_mut()
        .and_then(|m| m.remove("__broadcastCampaigns"))
        .and_then(|v| match v {
            Value::Array(a) => Some(a),
            _ => None,
        })
        .unwrap_or_default();

    Ok(Some(AppSnapshot {
        phones: load_table(conn, "phones")?,
        contacts: load_table(conn, "contacts")?,
        chats: load_chats_with_history(conn)?,
        messages: load_messages_boot(conn)?,
        follow_ups: load_table(conn, "follow_ups")?,
        activities: load_activities_boot(conn)?,
        settings,
        draft_reply_by_chat_id,
        broadcast_campaigns,
        dirty: None,
        deleted_message_ids: Vec::new(),
        replace_messages: false,
        chat_message_remaps: Vec::new(),
        chat_account_remaps: Vec::new(),
        row_deltas: None,
    }))
}

pub fn load_full_history(conn: &Connection) -> Result<Value, String> {
    Ok(serde_json::json!({
        "messages": load_table(conn, "messages")?,
        "activities": load_table(conn, "activities")?,
    }))
}

pub fn db_info(conn: &Connection) -> Result<Value, String> {
    let contacts: i64 = conn
        .query_row("SELECT COUNT(*) FROM contacts", [], |r| r.get(0))
        .unwrap_or(0);
    let messages: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
        .unwrap_or(0);
    let activities: i64 = conn
        .query_row("SELECT COUNT(*) FROM activities", [], |r| r.get(0))
        .unwrap_or(0);
    let last: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'last_saved_at'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    Ok(serde_json::json!({
        "engine": "sqlite",
        "snapshotRowDeltas": true,
        "contacts": contacts,
        "messages": messages,
        "activities": activities,
        "lastSavedAt": last,
    }))
}

pub fn clear_chat_messages(conn: &Connection, chat_id: &str) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if fts_available(&tx) {
        tx.execute(
            "DELETE FROM messages_fts_keys WHERE id IN (SELECT id FROM messages WHERE chat_id = ?1)",
            params![chat_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute("DELETE FROM messages WHERE chat_id = ?1", params![chat_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub fn clear_remote_messages(
    conn: &Connection,
    remote_jid: &str,
    account_id: Option<&str>,
) -> Result<(), String> {
    clear_remote_messages_before(conn, remote_jid, account_id, None)
}

pub fn clear_remote_messages_before(
    conn: &Connection,
    remote_jid: &str,
    account_id: Option<&str>,
    before: Option<&str>,
) -> Result<(), String> {
    let account_id = account_id.unwrap_or("");
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if fts_available(&tx) {
        tx.execute(
            "DELETE FROM messages_fts_keys WHERE id IN (
                SELECT id FROM messages
                WHERE (
                    json_extract(json, '$.waKey.remoteJid') = ?1
                    OR json_extract(json, '$.groupJid') = ?1
                ) AND (
                    ?2 = '' OR
                    COALESCE(
                        json_extract(json, '$.accountId'),
                        json_extract(json, '$.deviceId'),
                        ''
                    ) IN ('', ?2)
                ) AND (?3 IS NULL OR sent_at IS NULL OR sent_at = '' OR julianday(sent_at) <= julianday(?3))
            )",
            params![remote_jid, account_id, before],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "DELETE FROM messages
         WHERE (
             json_extract(json, '$.waKey.remoteJid') = ?1
             OR json_extract(json, '$.groupJid') = ?1
         ) AND (
             ?2 = '' OR
             COALESCE(
                 json_extract(json, '$.accountId'),
                 json_extract(json, '$.deviceId'),
                 ''
             ) IN ('', ?2)
         ) AND (?3 IS NULL OR sent_at IS NULL OR sent_at = '' OR julianday(sent_at) <= julianday(?3))",
        params![remote_jid, account_id, before],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub fn delete_messages_by_keys(
    conn: &Connection,
    keys: &[String],
    account_id: Option<&str>,
) -> Result<(), String> {
    let account_id = account_id.unwrap_or("");
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let has_fts = fts_available(&tx);
    for key in keys.iter().filter(|key| !key.is_empty()) {
        if has_fts {
            tx.execute(
                "DELETE FROM messages_fts_keys WHERE id IN (
                    SELECT id FROM messages
                    WHERE (
                        id = ?1
                        OR json_extract(json, '$.waMessageId') = ?1
                        OR json_extract(json, '$.waKey.id') = ?1
                    ) AND (
                        ?2 = '' OR
                        COALESCE(
                            json_extract(json, '$.accountId'),
                            json_extract(json, '$.deviceId'),
                            ''
                        ) IN ('', ?2)
                    )
                )",
                params![key, account_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute(
            "DELETE FROM messages
             WHERE (
                 id = ?1
                 OR json_extract(json, '$.waMessageId') = ?1
                 OR json_extract(json, '$.waKey.id') = ?1
             ) AND (
                 ?2 = '' OR
                 COALESCE(
                     json_extract(json, '$.accountId'),
                     json_extract(json, '$.deviceId'),
                     ''
                 ) IN ('', ?2)
             )",
            params![key, account_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

#[allow(dead_code)]
pub fn clear_all(conn: &Connection) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if fts_available(&tx) {
        tx.execute("DELETE FROM messages_fts_keys", [])
            .map_err(|e| e.to_string())?;
    }
    tx.execute_batch(
        "DELETE FROM phones; DELETE FROM contacts; DELETE FROM chats; DELETE FROM messages; DELETE FROM blocked_chat_remaps; DELETE FROM follow_ups; DELETE FROM activities; DELETE FROM settings; DELETE FROM meta WHERE key = 'last_saved_at' OR key LIKE 'baileys.cursor.%';",
    ).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patched_sqlite_migrates_a_real_3460_file_without_losing_history() {
        use std::io::Read;
        assert!(
            rusqlite::version_number() >= 3_054_001,
            "bundled SQLite is older than the security baseline"
        );
        let mut bytes = Vec::new();
        bzip2::read::BzDecoder::new(
            include_bytes!("../../tests/fixtures/sqlite-3.46.0.bz2").as_slice(),
        )
        .take(1024 * 1024)
        .read_to_end(&mut bytes)
        .unwrap();
        assert_eq!(&bytes[..16], b"SQLite format 3\0");
        assert_eq!(
            u32::from_be_bytes(bytes[96..100].try_into().unwrap()),
            3_046_000
        );
        let root =
            std::env::temp_dir().join(format!("wap-sqlite-upgrade-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("legacy.db");
        std::fs::write(&path, bytes).unwrap();
        {
            let conn = Connection::open(&path).unwrap();
            migrate(&conn).unwrap();
            let mut snapshot = load_snapshot(&conn).unwrap().unwrap();
            assert_eq!(snapshot.contacts[0]["name"], "Legacy 安全测试");
            assert_eq!(snapshot.messages[0]["body"], "legacy bonjour 你好");
            assert_eq!(search_messages(&conn, "bonjour", 20).unwrap().len(), 1);
            snapshot.contacts[0]["notes"] = serde_json::json!("after upgrade");
            save_snapshot(&conn, &snapshot).unwrap();
        }
        {
            let conn = Connection::open(&path).unwrap();
            let snapshot = load_snapshot(&conn).unwrap().unwrap();
            assert_eq!(snapshot.contacts[0]["notes"], "after upgrade");
            assert_eq!(snapshot.messages[0]["id"], "legacy-message");
            assert_eq!(search_messages(&conn, "你好", 20).unwrap().len(), 1);
            assert_eq!(
                conn.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                    .unwrap(),
                "ok"
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inbound_lookup_excludes_outgoing_system_events_and_foreign_accounts() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let ids = [
            "empty",
            "outgoing",
            "text",
            "voice",
            "image",
            "system",
            "system_kind",
            "wrong_account",
            "legacy",
            "quote'); DROP TABLE messages;--",
        ];
        let messages = vec![
            serde_json::json!({"id":"out", "chatId":"outgoing", "accountId":"a", "direction":"out", "deliveryStatus":"read", "quoted":{"fromMe":false}}),
            serde_json::json!({"id":"text", "chatId":"text", "accountId":"a", "direction":"in", "body":"reply"}),
            serde_json::json!({"id":"voice", "chatId":"voice", "deviceId":"a", "direction":"in", "mediaType":"audio"}),
            serde_json::json!({"id":"image", "chatId":"image", "accountId":"a", "direction":"in", "mediaType":"image"}),
            serde_json::json!({"id":"system", "chatId":"system", "accountId":"a", "direction":"in", "mediaType":"system"}),
            serde_json::json!({"id":"system-kind", "chatId":"system_kind", "accountId":"a", "direction":"in", "systemKind":"call"}),
            serde_json::json!({"id":"wrong", "chatId":"wrong_account", "accountId":"", "deviceId":"b", "direction":"in"}),
            serde_json::json!({"id":"legacy", "chatId":"legacy", "direction":"in"}),
            serde_json::json!({"id":"quote", "chatId":ids[9], "direction":"in"}),
        ];
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: ids
                    .iter()
                    .map(|id| serde_json::json!({"id":id, "phoneId":"a"}))
                    .collect(),
                messages,
                ..Default::default()
            },
        )
        .unwrap();
        let requested: Vec<String> = ids
            .iter()
            .map(|id| id.to_string())
            .chain(std::iter::once("text".into()))
            .collect();
        assert_eq!(
            chats_with_inbound(&conn, &requested).unwrap(),
            ["text", "voice", "image", "legacy", ids[9]]
        );
        assert!(chats_with_inbound(&conn, &["missing".into()]).is_err());
        assert!(chats_with_inbound(&conn, &["x".repeat(1001)]).is_err());
        assert!(chats_with_inbound(&conn, &vec!["empty".into(); 50_001]).is_err());
        assert_eq!(count_messages_for_chat(&conn, "text").unwrap(), 1);
    }

    #[test]
    fn latest_outgoing_receipt_ignores_newer_inbound_and_system_rows() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut messages = vec![
            serde_json::json!({"id":"older-double", "chatId":"cold", "direction":"out", "deliveryStatus":"delivered", "sentAt":"2025-01-02T00:00:00Z"}),
            serde_json::json!({"id":"last-single", "chatId":"cold", "direction":"out", "deliveryStatus":"server", "sentAt":"2025-01-02T00:00:00.500Z"}),
            serde_json::json!({"id":"system", "chatId":"cold", "direction":"out", "mediaType":"system", "sentAt":"2026-01-01T00:00:00.000Z"}),
        ];
        messages.extend((0..2002).map(|i| serde_json::json!({
            "id": format!("incoming-{i}"), "chatId": "cold", "direction": "in", "sentAt": "2026-11-01T00:00:00.000Z"
        })));
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![serde_json::json!({"id":"cold"})],
                messages,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(load_messages_boot(&conn)
            .unwrap()
            .iter()
            .all(|message| message["id"] != "last-single"));
        assert_eq!(
            latest_outgoing_message(&conn, "cold").unwrap().unwrap()["id"],
            "last-single"
        );
        assert!(latest_outgoing_message(&conn, "missing").unwrap().is_none());
    }

    #[test]
    fn inbound_lookup_checks_replies_older_than_the_boot_message_window() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut messages = vec![
            serde_json::json!({"id":"old-reply", "chatId":"cold", "direction":"in", "accountId":"a", "sentAt":"2000-01-01T00:00:00Z"}),
        ];
        messages.extend((0..2002).map(|i| serde_json::json!({"id":format!("out-{i}"), "chatId":"cold", "direction":"out", "accountId":"a", "deliveryStatus":"sent", "sentAt":"2026-11-02T00:00:00Z"})));
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![serde_json::json!({"id":"cold", "accountId":"a"})],
                messages,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(load_messages_boot(&conn)
            .unwrap()
            .iter()
            .all(|message| message["id"] != "old-reply"));
        assert_eq!(
            chats_with_inbound(&conn, &["cold".into()]).unwrap(),
            ["cold"]
        );
    }

    #[test]
    fn latest_conversation_ignores_failed_uncertain_and_other_account_messages() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(&conn, &AppSnapshot {
            chats: vec![serde_json::json!({"id":"chat","accountId":"a"})],
            messages: vec![
                serde_json::json!({"id":"ok","chatId":"chat","direction":"in","accountId":"a","sentAt":"2026-11-01T00:00:00Z"}),
                serde_json::json!({"id":"failed","chatId":"chat","direction":"out","deliveryStatus":"failed","sentAt":"2026-11-02T00:00:00Z"}),
                serde_json::json!({"id":"unknown","chatId":"chat","direction":"out","deliveryStatus":"sent","deliveryUncertain":true,"sentAt":"2026-11-03T00:00:00Z"}),
                serde_json::json!({"id":"other","chatId":"chat","direction":"in","accountId":"b","sentAt":"2026-11-04T00:00:00Z"}),
            ],
            ..Default::default()
        }).unwrap();
        assert_eq!(latest_conversation_by_chat(&conn, &["chat".into()]).unwrap(),
            vec![("chat".into(), "2026-11-01T00:00:00Z".into())]);
    }

    #[test]
    fn legacy_invalid_utf8_does_not_block_backup_or_message_reads() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut bytes = br#"{"id":"legacy","chatId":"chat","direction":"in","body":""#.to_vec();
        bytes.extend_from_slice("中文 😀 avant ".as_bytes());
        bytes.push(0xff);
        bytes.extend_from_slice(" après\",\"sentAt\":\"2026-10-31T00:00:00Z\"}".as_bytes());
        conn.execute("INSERT INTO messages(id, chat_id, sent_at, json) VALUES ('legacy', 'chat', '2026-10-31T00:00:00Z', CAST(?1 AS TEXT))", params![bytes]).unwrap();
        let clean = serde_json::json!({"id":"clean","chatId":"chat","body":"normal 😀"});
        conn.execute(
            "INSERT INTO messages(id, chat_id, json) VALUES ('clean', 'chat', ?1)",
            params![clean.to_string()],
        )
        .unwrap();
        let full = load_full_history(&conn).unwrap();
        let messages = full["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(
            messages.iter().find(|m| m["id"] == "legacy").unwrap()["body"],
            "中文 😀 avant � après"
        );
        assert!(messages.contains(&clean));
        assert_eq!(
            get_message_by_id(&conn, "legacy").unwrap().unwrap()["body"],
            "中文 😀 avant � après"
        );
        assert_eq!(
            load_messages_page(&conn, "chat", None, None, 50)
                .unwrap()
                .len(),
            2
        );
        assert_eq!(load_messages_boot(&conn).unwrap().len(), 2);
        let original: Vec<u8> = conn
            .query_row(
                "SELECT CAST(json AS BLOB) FROM messages WHERE id = 'legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(original, bytes);
    }

    #[test]
    fn backup_still_rejects_broken_json_and_wrong_sql_types() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO activities(id, json) VALUES ('broken', '{broken')",
            [],
        )
        .unwrap();
        assert!(load_full_history(&conn).is_err());
        conn.execute(
            "UPDATE activities SET json = ?1 WHERE id = 'broken'",
            params![vec![0xffu8]],
        )
        .unwrap();
        assert!(load_full_history(&conn).is_err());
    }

    #[test]
    fn chat_activity_requires_real_messages_from_the_chat_account() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        for id in [
            "real",
            "preview",
            "system",
            "wrong-owner",
            "pending",
            "failed",
            "cold",
        ] {
            let chat = serde_json::json!({"id": id, "accountId": "wa-a", "lastMessage": "stale preview", "hasMessageHistory": true});
            conn.execute(
                "INSERT INTO chats(id, json) VALUES (?1, ?2)",
                params![id, chat.to_string()],
            )
            .unwrap();
        }
        for (id, direction, owner, media, delivery) in [
            ("real", "in", "wa-a", "", ""),
            ("system", "in", "wa-a", "system", ""),
            ("wrong-owner", "in", "wa-b", "", ""),
            ("pending", "out", "wa-a", "", "pending"),
            ("failed", "out", "wa-a", "", "failed"),
            ("cold", "out", "wa-a", "", "sent"),
        ] {
            let msg = serde_json::json!({"id": id, "chatId": id, "direction": direction, "deviceId": owner, "mediaType": media, "deliveryStatus": delivery});
            conn.execute(
                "INSERT INTO messages(id, chat_id, json) VALUES (?1, ?1, ?2)",
                params![id, msg.to_string()],
            )
            .unwrap();
        }
        let chats = load_chats_with_history(&conn).unwrap();
        for chat in chats {
            let id = chat["id"].as_str().unwrap();
            assert_eq!(
                chat["hasMessageHistory"],
                id == "real" || id == "cold",
                "{id}"
            );
        }
    }
    use serde_json::json;

    #[test]
    fn chat_drafts_survive_reopen_settings_delta_and_individual_clear() {
        let path =
            std::env::temp_dir().join(format!("bridgecrm-drafts-{}.db", uuid::Uuid::new_v4()));
        let conn = Connection::open(&path).unwrap();
        migrate(&conn).unwrap();
        let drafts = json!({
            "chat-account-a-peer": "报价 €120\n请确认。",
            "chat-account-b-peer": "Bonjour, votre commande est prête."
        })
        .as_object()
        .unwrap()
        .clone();
        save_snapshot(
            &conn,
            &AppSnapshot {
                settings: json!({"theme":"dark"}),
                draft_reply_by_chat_id: drafts.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            load_snapshot(&conn)
                .unwrap()
                .unwrap()
                .draft_reply_by_chat_id,
            drafts
        );

        save_snapshot(
            &conn,
            &AppSnapshot {
                settings: json!({"theme":"light"}),
                dirty: Some(PersistDirtyFlags {
                    settings: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            load_snapshot(&conn)
                .unwrap()
                .unwrap()
                .draft_reply_by_chat_id,
            drafts
        );
        drop(conn);

        let conn = Connection::open(&path).unwrap();
        migrate(&conn).unwrap();
        let mut remaining = load_snapshot(&conn)
            .unwrap()
            .unwrap()
            .draft_reply_by_chat_id;
        assert_eq!(remaining, drafts);
        remaining.remove("chat-account-a-peer");
        save_snapshot(
            &conn,
            &AppSnapshot {
                draft_reply_by_chat_id: remaining.clone(),
                dirty: Some(PersistDirtyFlags {
                    drafts: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        let loaded = load_snapshot(&conn).unwrap().unwrap();
        assert_eq!(loaded.draft_reply_by_chat_id, remaining);
        assert_eq!(loaded.settings["theme"], "light");
        clear_all(&conn).unwrap();
        assert!(load_snapshot(&conn).unwrap().is_none());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM settings WHERE key = 'chat_drafts'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        drop(conn);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn chat_drafts_reject_invalid_or_oversized_input_without_changing_saved_state() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let original = json!({"chat":"keep me"}).as_object().unwrap().clone();
        save_snapshot(
            &conn,
            &AppSnapshot {
                settings: json!({"theme":"dark"}),
                draft_reply_by_chat_id: original.clone(),
                ..Default::default()
            },
        )
        .unwrap();

        let too_many = (0..=CHAT_DRAFTS_MAX_ENTRIES)
            .map(|i| (format!("chat-{i}"), json!("x")))
            .collect();
        let too_large = (0..33)
            .map(|i| (format!("chat-{i}"), json!("x".repeat(CHAT_DRAFT_MAX_UTF16))))
            .collect();
        // Escaped JSON size is bounded too, even when raw UTF-8 is below 2 MiB.
        let escaped_too_large = (0..6)
            .map(|i| {
                (
                    format!("chat-{i}"),
                    json!("\0".repeat(CHAT_DRAFT_MAX_UTF16)),
                )
            })
            .collect();
        for drafts in [
            json!({"chat": 42}).as_object().unwrap().clone(),
            json!({"chat": "x".repeat(CHAT_DRAFT_MAX_UTF16 + 1)})
                .as_object()
                .unwrap()
                .clone(),
            json!({"chat": "😀".repeat(CHAT_DRAFT_MAX_UTF16 / 2 + 1)})
                .as_object()
                .unwrap()
                .clone(),
            too_many,
            too_large,
            escaped_too_large,
        ] {
            assert!(save_snapshot(
                &conn,
                &AppSnapshot {
                    settings: json!({"theme":"changed"}),
                    draft_reply_by_chat_id: drafts,
                    ..Default::default()
                }
            )
            .is_err());
            let loaded = load_snapshot(&conn).unwrap().unwrap();
            assert_eq!(loaded.draft_reply_by_chat_id, original);
            assert_eq!(loaded.settings["theme"], "dark");
        }
        let allowed = json!({
            "chat-a": "x".repeat(CHAT_DRAFT_MAX_UTF16),
            "chat-b": "😀".repeat(CHAT_DRAFT_MAX_UTF16 / 2)
        })
        .as_object()
        .unwrap()
        .clone();
        save_snapshot(
            &conn,
            &AppSnapshot {
                draft_reply_by_chat_id: allowed.clone(),
                dirty: Some(PersistDirtyFlags {
                    drafts: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            load_snapshot(&conn)
                .unwrap()
                .unwrap()
                .draft_reply_by_chat_id,
            allowed
        );

        // A later SQL failure rolls back settings and drafts together.
        conn.execute_batch("CREATE TRIGGER reject_drafts BEFORE INSERT ON settings WHEN NEW.key = 'chat_drafts' BEGIN SELECT RAISE(ABORT, 'test failure'); END;").unwrap();
        assert!(save_snapshot(
            &conn,
            &AppSnapshot {
                settings: json!({"theme":"changed"}),
                draft_reply_by_chat_id: original,
                ..Default::default()
            }
        )
        .is_err());
        let loaded = load_snapshot(&conn).unwrap().unwrap();
        assert_eq!(loaded.settings["theme"], "dark");
        assert_eq!(loaded.draft_reply_by_chat_id, allowed);

        for invalid in [json!([]), json!(null), json!("text")] {
            assert!(serde_json::from_value::<AppSnapshot>(json!({
                "phones":[], "contacts":[], "chats":[], "messages":[], "draftReplyByChatId":invalid
            }))
            .is_err());
        }
    }

    #[test]
    fn old_snapshots_default_to_empty_drafts_and_draft_only_row_is_not_app_state() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let old: AppSnapshot = serde_json::from_value(json!({
            "phones":[], "contacts":[], "chats":[], "messages":[], "settings":{"theme":"dark"}
        }))
        .unwrap();
        assert!(old.draft_reply_by_chat_id.is_empty());
        assert!(
            !serde_json::from_value::<PersistDirtyFlags>(json!({"settings":true}))
                .unwrap()
                .drafts
        );
        save_snapshot(&conn, &old).unwrap();
        assert!(load_snapshot(&conn)
            .unwrap()
            .unwrap()
            .draft_reply_by_chat_id
            .is_empty());
        conn.execute("DELETE FROM settings WHERE key = 'chat_drafts'", [])
            .unwrap();
        assert!(load_snapshot(&conn)
            .unwrap()
            .unwrap()
            .draft_reply_by_chat_id
            .is_empty());

        clear_all(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                draft_reply_by_chat_id: json!({"chat":"orphan"}).as_object().unwrap().clone(),
                dirty: Some(PersistDirtyFlags {
                    drafts: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(load_snapshot(&conn).unwrap().is_none());
    }

    fn message_dirty() -> PersistDirtyFlags {
        PersistDirtyFlags {
            messages: true,
            ..Default::default()
        }
    }

    fn message(id: &str, chat_id: &str, remote_jid: &str) -> Value {
        json!({
            "id": id,
            "chatId": chat_id,
            "sentAt": "2026-08-12T10:00:00.000Z",
            "body": id,
            "waKey": { "id": id, "remoteJid": remote_jid, "fromMe": false }
        })
    }

    fn account_message(id: &str, protocol_id: &str, account_id: &str, remote_jid: &str) -> Value {
        json!({
            "id": id,
            "chatId": format!("chat-{account_id}"),
            "accountId": account_id,
            "sentAt": "2026-08-12T10:00:00.000Z",
            "body": id,
            "waKey": {
                "id": protocol_id,
                "remoteJid": remote_jid,
                "fromMe": false
            }
        })
    }

    #[test]
    fn boot_keeps_old_outbox_and_scheduled_references_beyond_history_cap() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut messages: Vec<Value> = (0..2005)
            .map(|i| message(&format!("recent-{i:04}"), "chat", "peer"))
            .collect();
        for (id, status, retry) in [
            ("old-queued", "queued", ""),
            ("old-pending", "pending", ""),
            ("old-retry", "failed", "2020-01-01"),
            ("old-hard-failure", "failed", ""),
            ("old-task-result", "sent", ""),
            ("old-broadcast-receipt", "delivered", ""),
            ("old-plan-receipt", "read", ""),
            ("old-plan-rejected-step", "failed", ""),
            ("old-history", "sent", ""),
        ] {
            messages.push(json!({"id":id, "chatId":"chat", "body":"hello", "waSendRejected":id == "old-plan-rejected-step",
                "direction":"out", "sentAt":"2020-01-01", "deliveryStatus":status,
                "nextAttemptAt":retry}));
        }
        save_snapshot(
            &conn,
            &AppSnapshot {
                messages,
                dirty: Some(message_dirty()),
                ..Default::default()
            },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings(key, value) VALUES ('app', ?1)",
            params![
                json!({"scheduledMessages":[{"status":"queued", "messageId":"old-task-result"}],
                    "__broadcastCampaigns":[{"items":[{"status":"failed","messageId":"old-broadcast-receipt"}]}],
                    "scheduledPlans":[{"items":[{"status":"unknown","messageId":"old-plan-receipt"},
                        {"status":"sent","messageIds":["old-plan-rejected-step"]}]}]})
                    .to_string()
            ],
        )
        .unwrap();
        let loaded = load_messages_boot(&conn).unwrap();
        assert_eq!(loaded.len(), 2007);
        for id in ["old-queued", "old-pending", "old-retry", "old-task-result", "old-broadcast-receipt", "old-plan-receipt", "old-plan-rejected-step"] {
            assert!(
                loaded.iter().any(|message| message["id"] == id),
                "missing {id}"
            );
        }
        for id in ["old-hard-failure", "old-history", "recent-0000"] {
            assert!(
                !loaded.iter().any(|message| message["id"] == id),
                "unexpected {id}"
            );
        }
    }

    #[test]
    fn boot_keeps_cold_follow_up_context_and_uncertain_outreach() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut messages: Vec<_> = (0..2005)
            .map(|i| message(&format!("recent-{i:04}"), "busy-account", "peer"))
            .collect();
        for (chat, status) in [("active", "read"), ("outbox", "queued"), ("closed", "read")] {
            let root = format!("{chat}-root");
            messages.extend([
                json!({"id":root,"chatId":chat,"direction":"in","sentAt":"2026-01-01T09:00:00Z"}),
                json!({"id":format!("{chat}-first"),"chatId":chat,"direction":"out","sentAt":"2026-01-01T10:00:00Z","systemKind":"ai_auto_reply","deliveryStatus":"delivered","aiReplyInboundId":root,"aiAutoFollowUpSentAt":11}),
                json!({"id":format!("{chat}-next"),"chatId":chat,"direction":"out","sentAt":"2026-01-02T09:00:00Z","systemKind":"ai_auto_reply","deliveryStatus":status,"aiAutoFollowUpRootId":root,"aiAutoFollowUpStep":1,"aiAutoFollowUpSentAt":12}),
            ]);
        }
        messages.extend([
            json!({"id":"closed-replied","chatId":"closed","direction":"in","sentAt":"2026-01-03T09:00:00Z"}),
            json!({"id":"old-unknown","chatId":"other-wa-account","direction":"out","sentAt":"2026-01-01T09:00:00Z","systemKind":"ai_proactive","deliveryStatus":"failed","deliveryUncertain":true}),
            json!({"id":"old-resolved","chatId":"other-wa-account","direction":"out","sentAt":"2026-01-01T10:00:00Z","systemKind":"ai_proactive","deliveryStatus":"delivered","deliveryUncertain":true}),
        ]);
        save_snapshot(&conn, &AppSnapshot { messages, dirty: Some(message_dirty()), ..Default::default() }).unwrap();
        conn.execute(
            "INSERT INTO settings(key, value) VALUES ('app', ?1)",
            params![json!({"aiAutoFollowUpEnabled":true,"aiAutoFollowUpEnabledAt":1,"aiAutoFollowUpDelaysMinutes":[60,120]}).to_string()],
        ).unwrap();

        let loaded = load_snapshot(&conn).unwrap().unwrap().messages;
        for id in ["active-root", "active-first", "active-next", "outbox-root", "outbox-first", "outbox-next", "old-unknown"] {
            assert!(loaded.iter().any(|message| message["id"] == id), "missing {id}");
        }
        for id in ["closed-root", "closed-next", "old-resolved", "recent-0000"] {
            assert!(!loaded.iter().any(|message| message["id"] == id), "unexpected {id}");
        }
    }

    #[test]
    fn message_delta_deletes_rows_and_replace_removes_old_history() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();

        let first = AppSnapshot {
            messages: vec![
                message("m1", "chat-1", "111@s.whatsapp.net"),
                message("m2", "chat-2", "222@s.whatsapp.net"),
            ],
            dirty: Some(message_dirty()),
            ..Default::default()
        };
        save_snapshot(&conn, &first).unwrap();

        let delta = AppSnapshot {
            deleted_message_ids: vec!["m1".into()],
            dirty: Some(message_dirty()),
            ..Default::default()
        };
        save_snapshot(&conn, &delta).unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );

        let replacement = AppSnapshot {
            messages: vec![message("m3", "chat-3", "333@s.whatsapp.net")],
            replace_messages: true,
            dirty: Some(message_dirty()),
            ..Default::default()
        };
        save_snapshot(&conn, &replacement).unwrap();
        let ids: Vec<String> = conn
            .prepare("SELECT id FROM messages ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(ids, vec!["m3"]);
    }

    #[test]
    fn remote_clear_removes_cold_history_by_jid() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                messages: vec![
                    message("m1", "chat-1", "111@s.whatsapp.net"),
                    message("m2", "chat-1", "111@s.whatsapp.net"),
                    message("m3", "chat-2", "222@s.whatsapp.net"),
                ],
                dirty: Some(message_dirty()),
                ..Default::default()
            },
        )
        .unwrap();

        clear_remote_messages(&conn, "111@s.whatsapp.net", None).unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn protocol_message_key_deletes_cold_history() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                messages: vec![message("local-id", "chat-1", "111@s.whatsapp.net")],
                dirty: Some(message_dirty()),
                ..Default::default()
            },
        )
        .unwrap();

        delete_messages_by_keys(&conn, &["local-id".into()], None).unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn remote_deletes_are_isolated_by_account() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                messages: vec![
                    account_message("a-1", "shared-key", "account-a", "111@s.whatsapp.net"),
                    account_message("b-1", "shared-key", "account-b", "111@s.whatsapp.net"),
                ],
                dirty: Some(message_dirty()),
                ..Default::default()
            },
        )
        .unwrap();

        delete_messages_by_keys(&conn, &["shared-key".into()], Some("account-a")).unwrap();
        let remaining: String = conn
            .query_row("SELECT id FROM messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, "b-1");

        clear_remote_messages(&conn, "111@s.whatsapp.net", Some("account-b")).unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn settings_contacts_and_chats_round_trip() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();

        let snapshot = AppSnapshot {
            contacts: vec![json!({
                "id": "contact-1",
                "name": "Alice",
                "phone": "+33123456789"
            })],
            chats: vec![json!({
                "id": "chat-contact-1",
                "contactId": "contact-1",
                "contactName": "Alice",
                "lastMessage": "Bonjour"
            })],
            messages: vec![json!({
                "id": "message-1",
                "chatId": "chat-contact-1",
                "direction": "out",
                "body": "Bonjour",
                "sentAt": "2026-09-21T10:00:00.000Z",
                "deliveryStatus": "sent"
            })],
            settings: json!({
                "chatFolders": [{
                    "id": "folder-1",
                    "name": "客户",
                    "chatIds": ["chat-contact-1"],
                    "scope": { "type": "all" }
                }]
            }),
            dirty: Some(PersistDirtyFlags {
                contacts: true,
                chats: true,
                messages: true,
                settings: true,
                ..Default::default()
            }),
            ..Default::default()
        };

        save_snapshot(&conn, &snapshot).unwrap();
        let loaded = load_snapshot(&conn).unwrap().unwrap();

        assert_eq!(loaded.contacts[0]["name"], "Alice");
        assert_eq!(loaded.chats[0]["contactId"], "contact-1");
        assert_eq!(loaded.chats[0]["hasOutgoingHistory"], true);
        assert_eq!(
            loaded.chats[0]["lastSuccessfulOutgoing"]["at"],
            "2026-09-21T10:00:00.000Z"
        );
        assert_eq!(loaded.settings["chatFolders"][0]["id"], "folder-1");
        assert_eq!(
            loaded.settings["chatFolders"][0]["chatIds"][0],
            "chat-contact-1"
        );
    }
    #[test]
    fn cold_history_keeps_the_latest_successful_sender_and_ignores_pending_failed_unknown_and_local(
    ) {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut messages = vec![
            serde_json::json!({"id":"old", "chatId":"cold", "accountId":"a", "direction":"out", "deliveryStatus":"sent", "sentAt":"2026-10-01T08:00:00Z"}),
            serde_json::json!({"id":"latest", "chatId":"cold", "accountId":"b", "direction":"out", "systemKind":"ai_auto_reply", "deliveryStatus":"read", "sentAt":"2026-10-01T09:00:00Z"}),
        ];
        for (id, status, uncertain) in [
            ("queued", "queued", false),
            ("failed", "failed", false),
            ("unknown", "sent", true),
            ("local", "local", false),
        ] {
            messages.push(serde_json::json!({"id":id, "chatId":"cold", "accountId":"a", "direction":"out", "deliveryStatus":status, "deliveryUncertain":uncertain, "sentAt":"2026-11-01T12:00:00Z"}));
        }
        messages.extend((0..2002).map(|i| serde_json::json!({"id":format!("incoming-{i}"), "chatId":"cold", "accountId":"a", "direction":"in", "sentAt":"2026-11-02T00:00:00Z"})));
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![serde_json::json!({"id":"cold", "accountId":"a"})],
                messages,
                ..Default::default()
            },
        )
        .unwrap();
        let loaded = load_snapshot(&conn).unwrap().unwrap();
        assert!(!loaded
            .messages
            .iter()
            .any(|message| message["id"] == "latest"));
        assert_eq!(
            loaded.chats[0]["lastSuccessfulOutgoing"]["at"],
            "2026-10-01T09:00:00.000Z"
        );
        assert_eq!(loaded.chats[0]["lastSuccessfulOutgoing"]["accountId"], "b");
    }

    #[test]
    fn cold_history_keeps_first_contact_across_the_boot_message_window() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut messages = vec![
            json!({"id":"first-out", "chatId":"old", "accountId":"a", "direction":"out", "systemKind":"scheduled_plan", "deliveryStatus":"sent", "sentAt":"2026-08-01T10:00:00Z"}),
            json!({"id":"first-in", "chatId":"new", "accountId":"a", "direction":"in", "sentAt":"2026-08-02T10:00:00Z"}),
            json!({"id":"foreign", "chatId":"new", "accountId":"b", "direction":"out", "sentAt":"2026-07-01T10:00:00Z"}),
            json!({"id":"system", "chatId":"new", "accountId":"a", "direction":"in", "systemKind":"group_participants", "sentAt":"2026-07-01T10:00:00Z"}),
            json!({"id":"failed", "chatId":"new", "accountId":"a", "direction":"out", "deliveryStatus":"failed", "sentAt":"2026-07-01T10:00:00Z"}),
            json!({"id":"uncertain", "chatId":"new", "accountId":"a", "direction":"out", "deliveryUncertain":true, "sentAt":"2026-07-01T10:00:00Z"}),
        ];
        messages.extend((0..2002).map(|i| json!({"id":format!("recent-{i}"), "chatId":"old", "accountId":"a", "direction":"in", "sentAt":"2026-11-09T10:00:00Z"})));
        save_snapshot(&conn, &AppSnapshot {
            chats: vec![json!({"id":"old", "accountId":"a"}), json!({"id":"new", "accountId":"a"})],
            messages,
            ..Default::default()
        }).unwrap();
        let loaded = load_snapshot(&conn).unwrap().unwrap();
        assert!(!loaded.messages.iter().any(|message| message["id"] == "first-out" || message["id"] == "first-in"));
        let old = loaded.chats.iter().find(|chat| chat["id"] == "old").unwrap();
        let new = loaded.chats.iter().find(|chat| chat["id"] == "new").unwrap();
        assert_eq!(old["firstConversationMessage"], json!({"at":"2026-08-01T10:00:00.000Z", "direction":"out"}));
        assert_eq!(new["firstConversationMessage"], json!({"at":"2026-08-02T10:00:00.000Z", "direction":"in"}));
    }

    #[test]
    fn clear_is_atomic_and_removes_search_index_and_save_timestamp() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                phones: vec![json!({"id":"phone"})],
                contacts: vec![json!({"id":"c"})],
                chats: vec![json!({"id":"chat", "contactId":"c"})],
                messages: vec![message("m", "chat", "peer")],
                settings: json!({"theme":"dark"}),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        conn.execute_batch("CREATE TRIGGER reject_clear BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'test failure'); END;").unwrap();
        assert!(clear_all(&conn).is_err());
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM phones", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages_fts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        conn.execute_batch("DROP TRIGGER reject_clear;").unwrap();
        clear_all(&conn).unwrap();
        for table in [
            "phones",
            "contacts",
            "chats",
            "messages",
            "messages_fts",
            "follow_ups",
            "activities",
            "settings",
        ] {
            assert_eq!(
                conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0,
                "{table}"
            );
        }
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM meta WHERE key = 'last_saved_at'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn hot_activity_save_preserves_cold_rows_but_restore_replaces_them() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let dirty = PersistDirtyFlags {
            activities: true,
            ..Default::default()
        };
        let activities = (0..2005)
            .map(|i| json!({"id":format!("a{i:04}"), "at":format!("2026-{i:04}")}))
            .collect();
        save_snapshot(
            &conn,
            &AppSnapshot {
                activities,
                dirty: Some(dirty.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        let mut hot = load_activities_boot(&conn).unwrap();
        assert_eq!(hot.len(), 2000);
        hot.push(json!({"id":"new", "at":"2027"}));
        save_snapshot(
            &conn,
            &AppSnapshot {
                activities: hot,
                dirty: Some(dirty.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM activities", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2006
        );
        save_snapshot(
            &conn,
            &AppSnapshot {
                activities: vec![json!({"id":"restored"})],
                replace_messages: true,
                dirty: Some(dirty),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            conn.query_row("SELECT id FROM activities", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "restored"
        );
    }

    #[test]
    fn deleted_contacts_remove_their_cold_activities() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                contacts: vec![json!({"id":"c"})],
                activities: vec![json!({"id":"a", "contactId":"c"})],
                ..Default::default()
            },
        )
        .unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                dirty: Some(PersistDirtyFlags {
                    contacts: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM activities", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn native_save_never_writes_credential_settings() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(&conn, &AppSnapshot {
            settings: json!({"customAiKey":"private", "transcriptionApiKey":"speech-private", "bridgeToken":"token", "theme":"dark"}),
            ..Default::default()
        }).unwrap();
        let settings = load_snapshot(&conn).unwrap().unwrap().settings;
        assert_eq!(settings["theme"], "dark");
        assert!(settings.get("customAiKey").is_none());
        assert!(settings.get("transcriptionApiKey").is_none());
        assert!(settings.get("bridgeToken").is_none());
    }

    #[test]
    fn history_summaries_seed_legacy_chats_and_refresh_one_batch_at_a_time() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(&conn, &AppSnapshot {
            chats: (0..65).map(|i| json!({"id": format!("chat-{i:02}"), "accountId":"wa-a"})).collect(),
            messages: vec![json!({"id":"reply", "chatId":"chat-32", "direction":"in", "sentAt":"2026-11-01T10:00:00Z"})],
            ..Default::default()
        }).unwrap();
        conn.execute_batch("DELETE FROM chat_history_summary; UPDATE meta SET value = '6' WHERE key = 'schema_version';").unwrap();
        migrate(&conn).unwrap();
        let pending = || conn.query_row("SELECT COUNT(*) FROM chat_history_summary WHERE dirty = 1", [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(pending(), 65);
        assert!(refresh_chat_history_batch(&conn).unwrap());
        assert_eq!(pending(), 33);
        let chats = load_chats_with_history(&conn).unwrap();
        assert_eq!(pending(), 0);
        assert_eq!(chats.iter().find(|c| c["id"] == "chat-32").unwrap()["hasMessageHistory"], true);
        let writes = conn.total_changes();
        assert_eq!(load_chats_with_history(&conn).unwrap(), chats);
        assert_eq!(conn.total_changes(), writes);
    }

    #[test]
    fn history_summary_invalidates_only_changed_chats_with_the_message_transaction() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(&conn, &AppSnapshot {
            chats: vec![json!({"id":"a", "accountId":"wa-a"}), json!({"id":"b", "accountId":"wa-b"})],
            messages: vec![
                json!({"id":"m", "chatId":"a", "accountId":"wa-a", "direction":"out", "phoneE164":"+12025550101", "systemKind":"broadcast_campaign", "deliveryStatus":"pending", "sentAt":"2026-11-01T10:00:00Z"}),
                json!({"id":"foreign", "chatId":"a", "accountId":"wa-b", "mediaType":"system"}),
            ],
            ..Default::default()
        }).unwrap();
        let state = |id: &str| conn.query_row(
            "SELECT dirty FROM chat_history_summary WHERE chat_id = ?1", [id], |row| row.get::<_, i64>(0),
        ).unwrap();
        let chat_a = || load_chats_with_history(&conn).unwrap().into_iter().find(|c| c["id"] == "a").unwrap();
        assert_eq!(chat_a()["historyRemapBlocked"], true);
        let tx = conn.unchecked_transaction().unwrap();
        tx.execute("DELETE FROM messages WHERE id = 'foreign'", []).unwrap();
        assert_eq!(state("a"), 1);
        tx.rollback().unwrap();
        assert_eq!(state("a"), 0);
        assert_eq!(chat_a()["historyRemapBlocked"], true);

        delete_messages_by_keys(&conn, &["foreign".into()], Some("wa-b")).unwrap();
        update_message_acks(&conn, &[json!({"id":"m", "ack":"sent", "fromMe":true, "remoteJid":"12025550101@s.whatsapp.net"})], "wa-a").unwrap();
        assert_eq!((state("a"), state("b")), (1, 0));
        let sent = chat_a();
        assert_eq!(sent["hasOutgoingHistory"], true);
        assert_eq!(sent["hasMessageHistory"], true);
        assert_eq!(sent["lastSuccessfulOutgoing"]["accountId"], "wa-a");
        assert!(sent.get("historyRemapBlocked").is_none());
        conn.execute_batch(
            "UPDATE chat_history_summary SET has_history = 0, has_outgoing = 0 WHERE chat_id = 'a';
             UPDATE meta SET value = '7' WHERE key = 'schema_version';"
        ).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(chat_a()["hasMessageHistory"], true);
        clear_chat_messages(&conn, "a").unwrap();
        assert_eq!((state("a"), state("b")), (1, 0));
        assert_eq!(chat_a()["hasMessageHistory"], false);
        assert!(chat_a().get("lastSuccessfulOutgoing").is_none());
    }

    #[test]
    fn folder_plan_history_keeps_the_sender_separate_from_the_folder_account() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(&conn, &AppSnapshot {
            chats: vec![
                json!({"id":"first", "accountId":"wa-a", "hasMessageHistory":true}),
                json!({"id":"existing", "accountId":"wa-a"}),
            ],
            messages: vec![
                json!({"id":"first-send", "chatId":"first", "accountId":"wa-b", "direction":"out", "systemKind":"scheduled_plan", "deliveryStatus":"sent", "sentAt":"2026-11-01T10:00:00Z"}),
                json!({"id":"earlier-own-send", "chatId":"existing", "accountId":"wa-a", "direction":"out", "systemKind":"scheduled_plan", "deliveryStatus":"sent", "sentAt":"2026-11-01T09:00:00Z"}),
                json!({"id":"later-foreign-send", "chatId":"existing", "accountId":"wa-b", "direction":"out", "systemKind":"scheduled_plan", "deliveryStatus":"sent", "sentAt":"2026-11-01T10:00:00Z"}),
            ],
            ..Default::default()
        }).unwrap();
        while refresh_chat_history_batch(&conn).unwrap() {}
        conn.execute_batch(
            "UPDATE chat_history_summary SET has_history = 0, has_outgoing = 0;
             UPDATE meta SET value = '8' WHERE key = 'schema_version';"
        ).unwrap();
        migrate(&conn).unwrap();
        for chat in load_chats_with_history(&conn).unwrap() {
            assert_eq!(chat["hasMessageHistory"], chat["id"] == "existing");
            assert_eq!(chat["lastSuccessfulOutgoing"]["accountId"], "wa-b");
        }
    }

    #[test]
    fn legacy_search_upgrade_assigns_stable_keys_and_rebuilds_only_once() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta VALUES ('schema_version', '5');
             CREATE TABLE messages (id TEXT PRIMARY KEY, chat_id TEXT, sent_at TEXT, json TEXT NOT NULL);
             INSERT INTO messages VALUES ('a', 'chat', '', '{\"id\":\"a\",\"body\":\"bonjour\"}');
             INSERT INTO messages VALUES ('b', 'chat', '', '{\"id\":\"b\",\"body\":\"salut\"}');
             CREATE VIRTUAL TABLE messages_fts USING fts5(id UNINDEXED, body, caption, filename);
             INSERT INTO messages_fts(rowid, id, body) VALUES (90, 'a', 'obsolete');",
        ).unwrap();

        migrate(&conn).unwrap();
        assert_eq!(search_messages(&conn, "bonjour", 10).unwrap()[0]["id"], "a");
        assert!(search_messages(&conn, "obsolete", 10).unwrap().is_empty());
        let writes = conn.total_changes();
        migrate(&conn).unwrap();
        assert_eq!(conn.total_changes(), writes);

        conn.execute_batch("VACUUM").unwrap();
        delete_messages_by_keys(&conn, &["a".into()], None).unwrap();
        assert!(search_messages(&conn, "bonjour", 10).unwrap().is_empty());
        assert_eq!(search_messages(&conn, "salut", 10).unwrap()[0]["id"], "b");
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM messages_fts", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    }

    #[test]
    fn delivery_and_media_updates_preserve_search_rows_while_text_edits_replace_them() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut first = json!({"id":"first", "chatId":"chat", "direction":"out", "body":"bonjour", "deliveryStatus":"sent"});
        let save = |messages| save_snapshot(&conn, &AppSnapshot {
            messages,
            dirty: Some(PersistDirtyFlags { messages: true, ..Default::default() }),
            ..Default::default()
        }).unwrap();
        save(vec![first.clone(), json!({"id":"second", "body":"salut"})]);
        let row = || conn.query_row("SELECT rowid FROM messages_fts WHERE id='first'", [], |r| r.get::<_, i64>(0)).unwrap();
        let before = row();
        first["deliveryStatus"] = json!("read");
        first["mediaUrl"] = json!("https://example.com/media");
        save(vec![first.clone()]);
        assert_eq!(row(), before, "non-text updates must not rebuild the search row");
        first["body"] = json!("bonsoir");
        first["mediaCaption"] = json!("invitation");
        save(vec![first]);
        assert_eq!(row(), before, "text updates must keep the stable rowid");
        assert_eq!(conn.query_row("SELECT count(*) FROM messages_fts WHERE messages_fts MATCH 'bonjour'", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT count(*) FROM messages_fts WHERE messages_fts MATCH 'bonsoir OR invitation'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("SELECT count(*) FROM messages_fts", [], |r| r.get::<_, i64>(0)).unwrap(), 2);
    }

    #[test]
    fn ordinary_cold_receipts_are_returned_and_restore_the_sidebar_preview() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let at = "2026-12-03T20:25:00.000Z";
        let chat = json!({"id":"c", "accountId":"wa-a", "lastMessageDirection":"out", "lastMessage":"old preview", "updatedAt":"2026-12-03T20:25:30Z"});
        let message = json!({"id":"m", "chatId":"c", "sentAt":at, "body":"hello", "direction":"out",
            "accountId":"wa-a", "waMessageId":"remote", "phoneE164":"+12025550101", "deliveryStatus":"server"});
        save_snapshot(&conn, &AppSnapshot {
            chats: vec![chat],
            messages: vec![message],
            dirty: Some(PersistDirtyFlags { chats: true, messages: true, ..Default::default() }),
            ..Default::default()
        }).unwrap();
        for ack in ["delivered", "read"] {
            let rows = update_message_acks(&conn, &[json!({"id":"remote", "ack":ack, "fromMe":true,
                "remoteJid":"12025550101@s.whatsapp.net"})], "wa-a").unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["sidebarTail"], true);
            assert_eq!(rows[0]["deliveryStatus"], ack);
            let chats = load_chats_with_history(&conn).unwrap();
            assert_eq!(chats[0]["lastMessageReceipt"]["messageId"], "m");
            assert_eq!(chats[0]["lastMessageReceipt"]["status"], ack);
        }
    }

    #[test]
    fn cold_acks_are_scoped_monotonic_and_survive_stale_saves() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let dirty = PersistDirtyFlags {
            messages: true,
            ..Default::default()
        };
        let a = json!({"id":"a", "waMessageId":"same", "accountId":"wa-a", "direction":"out", "phoneE164":"+12025550101", "deliveryStatus":"sent"});
        let b = json!({"id":"b", "waMessageId":"same", "accountId":"wa-b", "direction":"out", "phoneE164":"+12025550101", "deliveryStatus":"sent"});
        save_snapshot(
            &conn,
            &AppSnapshot {
                messages: vec![a.clone(), b],
                dirty: Some(dirty.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        update_message_acks(&conn, &[json!({"id":"same", "ack":"failed", "error":"recipient rejected", "fromMe":true, "remoteJid":"12025550101@s.whatsapp.net"})], "wa-a").unwrap();
        update_message_acks(&conn, &[json!({"id":"same", "ack":"read", "fromMe":true, "remoteJid":"12025550102@s.whatsapp.net"})], "wa-a").unwrap();
        update_message_acks(&conn, &[json!({"id":"same", "ack":"server", "fromMe":true, "remoteJid":"12025550101@s.whatsapp.net"})], "wa-a").unwrap();
        assert_eq!(get_message_by_id(&conn, "a").unwrap().unwrap()["deliveryStatus"], "failed");
        save_snapshot(&conn, &AppSnapshot {
            messages: vec![a.clone()], dirty: Some(dirty.clone()), ..Default::default()
        }).unwrap();
        assert_eq!(get_message_by_id(&conn, "a").unwrap().unwrap()["lastError"], "recipient rejected");
        update_message_acks(&conn, &[json!({"id":"same", "ack":"read", "fromMe":true, "remoteJid":"12025550101@s.whatsapp.net"})], "wa-a").unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                messages: vec![a],
                dirty: Some(dirty),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            get_message_by_id(&conn, "a").unwrap().unwrap()["deliveryStatus"],
            "read"
        );
        assert_eq!(get_message_by_id(&conn, "a").unwrap().unwrap()["waReceiptStatus"], "read");
        assert_eq!(
            get_message_by_id(&conn, "b").unwrap().unwrap()["deliveryStatus"],
            "sent"
        );
    }

    #[test]
    fn cold_message_edit_keeps_original_identity_and_account() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let a = json!({"id":"a", "waMessageId":"same", "accountId":"wa-a", "direction":"in", "body":"Original", "translation":"Old translation", "sentAt":"2026-11-26T18:30:00Z"});
        let mut b = a.clone();
        b["id"] = json!("b");
        b["accountId"] = json!("wa-b");
        save_snapshot(&conn, &AppSnapshot { messages: vec![a, b], ..Default::default() }).unwrap();
        let edit = json!({"id":"same", "remoteJid":"123@s.whatsapp.net", "fromMe":false, "body":"Updated", "editedAt":2});
        update_message_edits(&conn, &[edit.clone()], "wa-a").unwrap();
        let mut stale = edit;
        stale["body"] = json!("Stale");
        stale["editedAt"] = json!(1);
        update_message_edits(&conn, &[stale], "wa-a").unwrap();
        let saved = get_message_by_id(&conn, "a").unwrap().unwrap();
        assert_eq!(saved["body"], "Updated");
        assert_eq!(saved["sentAt"], "2026-11-26T18:30:00Z");
        assert_eq!(saved["edited"], true);
        assert!(saved.get("translation").is_none());
        assert_eq!(get_message_by_id(&conn, "b").unwrap().unwrap()["body"], "Original");
    }

    #[test]
    fn cold_ack_lookup_uses_indexes_for_every_message_identifier() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let query = format!("EXPLAIN QUERY PLAN {ACK_MESSAGE_ROWS_SQL}");
        let mut stmt = conn.prepare(&query).unwrap();
        let plan = stmt
            .query_map(params!["missing", "wa-a"], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(!plan.contains("SCAN messages"), "{plan}");
        assert!(plan.contains("idx_messages_wa_message_id"), "{plan}");
        assert!(plan.contains("idx_messages_wa_key_id"), "{plan}");
        // 升级已有 v5 库时也补索引；再次启动不会重建。
        conn.execute_batch(
            "DROP INDEX idx_messages_wa_message_id; DROP INDEX idx_messages_wa_key_id;",
        )
        .unwrap();
        migrate(&conn).unwrap();
        update_message_acks(&conn, &[json!({"id":"missing", "ack":"read"})], "wa-a").unwrap();
        let indexes: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE name IN ('idx_messages_wa_message_id', 'idx_messages_wa_key_id')", [], |row| row.get(0)).unwrap();
        assert_eq!(indexes, 2);
    }

    #[test]
    fn row_deltas_touch_only_changed_rows_and_preserve_other_accounts_and_cold_history() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                contacts: vec![json!({"id":"a"}), json!({"id":"b"}), json!({"id":"other"})],
                chats: vec![json!({"id":"a"}), json!({"id":"b"}), json!({"id":"other"})],
                messages: vec![
                    json!({"id":"cold-a", "chatId":"a", "accountId":"one"}),
                    json!({"id":"cold-b", "chatId":"b", "accountId":"one"}),
                    json!({"id":"cold-other", "chatId":"other", "accountId":"two"}),
                ],
                activities: vec![
                    json!({"id":"act-b", "contactId":"b"}),
                    json!({"id":"act-other", "contactId":"other"}),
                ],
                ..Default::default()
            },
        )
        .unwrap();
        let before = conn.total_changes();
        save_snapshot(
            &conn,
            &AppSnapshot {
                contacts: vec![json!({"id":"a", "name":"changed"})],
                chats: vec![json!({"id":"a", "lastMessage":"new"})],
                dirty: Some(PersistDirtyFlags {
                    contacts: true,
                    chats: true,
                    ..Default::default()
                }),
                row_deltas: Some(RowDeltas {
                    contacts: Some(vec![]),
                    chats: Some(vec![]),
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(conn.total_changes() - before <= 3);
        assert_eq!(load_table(&conn, "contacts").unwrap().len(), 3);
        assert!(get_message_by_id(&conn, "cold-other").unwrap().is_some());
        save_snapshot(
            &conn,
            &AppSnapshot {
                dirty: Some(PersistDirtyFlags {
                    contacts: true,
                    chats: true,
                    ..Default::default()
                }),
                row_deltas: Some(RowDeltas {
                    contacts: Some(vec!["b".into()]),
                    chats: Some(vec!["b".into()]),
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(load_table(&conn, "contacts").unwrap().len(), 2);
        assert!(get_message_by_id(&conn, "cold-b").unwrap().is_none());
        assert!(get_message_by_id(&conn, "cold-a").unwrap().is_some());
        assert!(get_message_by_id(&conn, "cold-other").unwrap().is_some());
        assert_eq!(
            load_table(&conn, "activities").unwrap(),
            vec![json!({"id":"act-other", "contactId":"other"})]
        );
    }

    #[test]
    fn invalid_row_deltas_roll_back_and_complete_restore_retains_replacement_semantics() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                contacts: vec![json!({"id":"a", "name":"original"}), json!({"id":"b"})],
                ..Default::default()
            },
        )
        .unwrap();
        assert!(save_snapshot(
            &conn,
            &AppSnapshot {
                contacts: vec![json!({"id":"a", "name":"changed"})],
                dirty: Some(PersistDirtyFlags {
                    contacts: true,
                    ..Default::default()
                }),
                row_deltas: Some(RowDeltas {
                    contacts: Some(vec!["a".into()]),
                    ..Default::default()
                }),
                ..Default::default()
            }
        )
        .is_err());
        assert_eq!(
            load_table(&conn, "contacts").unwrap()[0]["name"],
            "original"
        );
        save_snapshot(
            &conn,
            &AppSnapshot {
                contacts: vec![json!({"id":"restored"})],
                replace_messages: true,
                row_deltas: Some(RowDeltas {
                    contacts: Some(vec![]),
                    chats: Some(vec![]),
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            load_table(&conn, "contacts").unwrap(),
            vec![json!({"id":"restored"})]
        );
    }

    #[test]
    fn replayed_clear_preserves_messages_after_the_delete_time() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        save_snapshot(&conn, &AppSnapshot {
            messages: vec![json!({"id":"old", "accountId":"wa-a", "sentAt":"2026-10-01T00:00:00Z", "waKey":{"remoteJid":"123@s.whatsapp.net"}}),
                json!({"id":"new", "accountId":"wa-a", "sentAt":"2026-10-02T00:00:00Z", "waKey":{"remoteJid":"123@s.whatsapp.net"}})],
            dirty: Some(PersistDirtyFlags { messages: true, ..Default::default() }), ..Default::default()
        }).unwrap();
        clear_remote_messages_before(
            &conn,
            "123@s.whatsapp.net",
            Some("wa-a"),
            Some("2026-10-01T00:00:00.000Z"),
        )
        .unwrap();
        assert!(get_message_by_id(&conn, "old").unwrap().is_none());
        assert!(get_message_by_id(&conn, "new").unwrap().is_some());
    }

    #[test]
    fn chat_merge_moves_cold_history_before_orphan_cleanup() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let target = json!({"id":"kept", "contactId":"customer", "accountId":"wa-a"});
        save_snapshot(&conn, &AppSnapshot {
            chats: vec![json!({"id":"old", "contactId":"duplicate", "accountId":"wa-a"}), target.clone()],
            messages: (0..400).map(|i| json!({"id":format!("cold-{i}"), "chatId":"old", "contactId":"duplicate", "accountId":"wa-a", "body":"history"})).collect(),
            ..Default::default()
        }).unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![target],
                messages: vec![],
                chat_message_remaps: vec![ChatMessageRemap {
                    from_chat_id: "old".into(),
                    to_chat_id: "kept".into(),
                    contact_id: "customer".into(),
                    account_id: "wa-a".into(),
                }],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(count_messages_for_chat(&conn, "kept").unwrap(), 400);
        assert_eq!(count_messages_for_chat(&conn, "old").unwrap(), 0);
        let message = get_message_by_id(&conn, "cold-0").unwrap().unwrap();
        assert_eq!(message["chatId"], "kept");
        assert_eq!(message["contactId"], "customer");
    }

    #[test]
    fn orphan_chat_owner_is_repaired_before_cold_history_merge() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let target = json!({"id":"kept", "contactId":"customer", "accountId":"wa-live"});
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![
                    json!({"id":"old", "contactId":"duplicate", "accountId":"wa-removed"}),
                    target.clone(),
                ],
                messages: vec![json!({"id":"cold", "chatId":"old", "contactId":"duplicate", "accountId":"wa-removed", "body":"history"})],
                ..Default::default()
            },
        )
        .unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![target],
                chat_account_remaps: vec![ChatAccountRemap {
                    chat_id: "old".into(),
                    from_account_id: "wa-removed".into(),
                    to_account_id: "wa-live".into(),
                }],
                chat_message_remaps: vec![ChatMessageRemap {
                    from_chat_id: "old".into(),
                    to_chat_id: "kept".into(),
                    contact_id: "customer".into(),
                    account_id: "wa-live".into(),
                }],
                ..Default::default()
            },
        )
        .unwrap();
        let message = get_message_by_id(&conn, "cold").unwrap().unwrap();
        assert_eq!(message["chatId"], "kept");
        assert_eq!(message["accountId"], "wa-live");
    }

    #[test]
    fn orphan_chat_owner_conflict_preserves_history_and_saves_unrelated_rows() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let target = json!({"id":"kept", "contactId":"customer", "accountId":"wa-live"});
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![
                    json!({"id":"old", "contactId":"duplicate", "accountId":"wa-removed"}),
                    target.clone(),
                ],
                messages: vec![json!({"id":"foreign", "chatId":"old", "accountId":"wa-other"})],
                ..Default::default()
            },
        )
        .unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![target],
                messages: vec![
                    json!({"id":"foreign", "chatId":"kept", "accountId":"wa-live"}),
                    json!({"id":"independent", "chatId":"kept", "accountId":"wa-live", "body":"new"}),
                ],
                deleted_message_ids: vec!["foreign".into()],
                settings: json!({"savedDespiteConflict":true}),
                chat_account_remaps: vec![ChatAccountRemap {
                    chat_id: "old".into(),
                    from_account_id: "wa-removed".into(),
                    to_account_id: "wa-live".into(),
                }],
                chat_message_remaps: vec![ChatMessageRemap {
                    from_chat_id: "old".into(),
                    to_chat_id: "kept".into(),
                    contact_id: "customer".into(),
                    account_id: "wa-live".into(),
                }],
                ..Default::default()
            }
        )
        .unwrap();
        save_snapshot(&conn, &AppSnapshot {
            chats: vec![json!({"id":"kept", "contactId":"customer", "accountId":"wa-live"})],
            messages: vec![json!({"id":"foreign", "chatId":"kept", "accountId":"wa-live"})],
            settings: json!({"savedDespiteConflict":true, "savedAgain":true}),
            ..Default::default()
        }).unwrap();
        assert_eq!(count_messages_for_chat(&conn, "old").unwrap(), 1);
        let message = get_message_by_id(&conn, "foreign").unwrap().unwrap();
        assert_eq!(message["chatId"], "old");
        assert_eq!(message["accountId"], "wa-other");
        assert_eq!(get_message_by_id(&conn, "independent").unwrap().unwrap()["body"], "new");
        let saved = load_snapshot(&conn).unwrap().unwrap();
        assert_eq!(saved.settings["savedAgain"], true);
        let old = saved.chats.iter().find(|chat| chat["id"] == "old").unwrap();
        assert_eq!(old["accountId"], "wa-removed");
        assert_eq!(old["historyRemapBlocked"], true);
    }

    #[test]
    fn chat_merge_skips_cross_account_history() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let target = json!({"id":"kept", "contactId":"customer", "accountId":"wa-b"});
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![json!({"id":"old"}), target.clone()],
                messages: vec![json!({"id":"cold", "chatId":"old", "accountId":"wa-a"})],
                ..Default::default()
            },
        )
        .unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![target],
                chat_message_remaps: vec![ChatMessageRemap {
                    from_chat_id: "old".into(),
                    to_chat_id: "kept".into(),
                    contact_id: "customer".into(),
                    account_id: "wa-b".into()
                }],
                ..Default::default()
            }
        )
        .unwrap();
        assert_eq!(count_messages_for_chat(&conn, "old").unwrap(), 1);
    }

    #[test]
    fn chat_merge_checks_source_owner_for_legacy_messages_without_account() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let target = json!({"id":"kept", "contactId":"customer", "accountId":"wa-b"});
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![json!({"id":"old", "phoneId":"wa-a"}), target.clone()],
                messages: vec![json!({"id":"legacy", "chatId":"old"})],
                ..Default::default()
            },
        )
        .unwrap();
        save_snapshot(
            &conn,
            &AppSnapshot {
                chats: vec![target],
                chat_message_remaps: vec![ChatMessageRemap {
                    from_chat_id: "old".into(),
                    to_chat_id: "kept".into(),
                    contact_id: "customer".into(),
                    account_id: "wa-b".into()
                }],
                ..Default::default()
            }
        )
        .unwrap();
        assert_eq!(count_messages_for_chat(&conn, "old").unwrap(), 1);
    }
}
