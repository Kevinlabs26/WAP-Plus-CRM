// Durable SQLite cursor persistence for Baileys background stream pumps.

use rusqlite::{params, Connection, OptionalExtension};

const CURSOR_KEY_PREFIX: &str = "baileys.cursor.";

pub fn cursor_meta_key(account_id: &str) -> String {
    format!("{CURSOR_KEY_PREFIX}{account_id}")
}

pub fn load_cursor(conn: &Connection, account_id: &str) -> Result<u64, String> {
    let key = cursor_meta_key(account_id);
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| format!("load baileys cursor failed: {err}"))?;
    Ok(stored
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .unwrap_or(0))
}

pub fn advance_cursor(conn: &Connection, account_id: &str, candidate: u64) -> Result<u64, String> {
    let current = load_cursor(conn, account_id)?;
    if candidate <= current {
        return Ok(current);
    }
    let key = cursor_meta_key(account_id);
    conn.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES (?1, ?2)",
        params![key, candidate.to_string()],
    )
    .map_err(|err| format!("save baileys cursor failed: {err}"))?;
    Ok(candidate)
}

pub fn seed_cursor_if_zero(
    conn: &Connection,
    account_id: &str,
    legacy_cursor: u64,
) -> Result<u64, String> {
    let current = load_cursor(conn, account_id)?;
    if current > 0 || legacy_cursor == 0 {
        return Ok(current);
    }
    advance_cursor(conn, account_id, legacy_cursor)
}

pub fn reset_cursor(conn: &Connection, account_id: &str) -> Result<(), String> {
    let key = cursor_meta_key(account_id);
    conn.execute("DELETE FROM meta WHERE key = ?1", params![key])
        .map_err(|err| format!("reset baileys cursor failed: {err}"))?;
    Ok(())
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn clear_all_cursors(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "DELETE FROM meta WHERE key LIKE ?1",
        params![format!("{CURSOR_KEY_PREFIX}%")],
    )
    .map_err(|err| format!("clear baileys cursors failed: {err}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_memory_meta_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)",
            [],
        )
        .unwrap();
        conn
    }

    #[test]
    fn cursor_advances_monotonically_and_resets_cleanly() {
        let conn = open_memory_meta_db();
        assert_eq!(load_cursor(&conn, "wa-a").unwrap(), 0);

        assert_eq!(advance_cursor(&conn, "wa-a", 12).unwrap(), 12);
        // Regressing cursor candidates must not overwrite higher persisted progress.
        assert_eq!(advance_cursor(&conn, "wa-a", 7).unwrap(), 12);
        assert_eq!(load_cursor(&conn, "wa-a").unwrap(), 12);

        // Seeding from legacy storage only applies when SQLite has no cursor yet.
        assert_eq!(seed_cursor_if_zero(&conn, "wa-a", 99).unwrap(), 12);
        assert_eq!(seed_cursor_if_zero(&conn, "wa-b", 25).unwrap(), 25);

        reset_cursor(&conn, "wa-a").unwrap();
        assert_eq!(load_cursor(&conn, "wa-a").unwrap(), 0);
        assert_eq!(load_cursor(&conn, "wa-b").unwrap(), 25);

        clear_all_cursors(&conn).unwrap();
        assert_eq!(load_cursor(&conn, "wa-b").unwrap(), 0);
    }
}
