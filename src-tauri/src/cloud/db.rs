use super::{cap, check_memory, memory::evict_memories_if_needed, Memory};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::time::Duration;

pub(super) const DEFAULT_BASE_URL: &str = "https://api.deepseek.com";
pub(super) const DEFAULT_MODEL: &str = "deepseek-flash";
const MAX_TITLE_CHARS: usize = 64;

#[derive(Serialize)]
pub struct Message {
    pub id: i64,
    pub role: String,
    pub text: String,
    pub had_image: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reasoning: String,
}

#[derive(Serialize)]
pub struct History {
    pub conversation_id: Option<i64>,
    pub messages: Vec<Message>,
}

#[derive(Serialize)]
pub struct Conversation {
    pub id: i64,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct CloudProfile {
    pub model: String,
    pub base_url: String,
}

pub(super) fn db_error(_: rusqlite::Error) -> String {
    "无法读取或写入小黑的聊天记录".into()
}

fn has_column(db: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = db.prepare(&sql)?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(cols.iter().any(|name| name == column))
}

fn ensure_column(db: &Connection, table: &str, column: &str, ddl: &str) -> rusqlite::Result<()> {
    if !has_column(db, table, column)? {
        let sql = format!("ALTER TABLE {table} ADD COLUMN {ddl}");
        db.execute_batch(&sql)?;
    }
    Ok(())
}

pub(super) fn init_db(db: &Connection) -> rusqlite::Result<()> {
    db.busy_timeout(Duration::from_secs(2))?;
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS profile (
           id INTEGER PRIMARY KEY CHECK(id=1),
           model TEXT NOT NULL,
           base_url TEXT NOT NULL DEFAULT 'https://api.deepseek.com'
         );
         INSERT OR IGNORE INTO profile(id,model) VALUES (1,'deepseek-flash');
         CREATE TABLE IF NOT EXISTS conversations (
           id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, updated INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS messages (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           conversation INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
           role TEXT NOT NULL,
           text TEXT NOT NULL,
           had_image INTEGER NOT NULL,
           reasoning TEXT NOT NULL DEFAULT ''
         );
         CREATE INDEX IF NOT EXISTS conversation_messages ON messages(conversation,id);
         CREATE TABLE IF NOT EXISTS memories (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           text TEXT NOT NULL UNIQUE,
           origin TEXT NOT NULL DEFAULT 'legacy',
           category TEXT NOT NULL DEFAULT 'general',
           importance INTEGER NOT NULL DEFAULT 3,
           updated_at INTEGER NOT NULL DEFAULT 0,
           last_used_at INTEGER NOT NULL DEFAULT 0,
           hit_count INTEGER NOT NULL DEFAULT 0
         );",
    )?;
    ensure_column(
        db,
        "profile",
        "base_url",
        "base_url TEXT NOT NULL DEFAULT 'https://api.deepseek.com'",
    )?;
    ensure_column(
        db,
        "messages",
        "reasoning",
        "reasoning TEXT NOT NULL DEFAULT ''",
    )?;
    ensure_column(
        db,
        "memories",
        "origin",
        "origin TEXT NOT NULL DEFAULT 'legacy'",
    )?;
    ensure_column(
        db,
        "memories",
        "category",
        "category TEXT NOT NULL DEFAULT 'general'",
    )?;
    ensure_column(
        db,
        "memories",
        "importance",
        "importance INTEGER NOT NULL DEFAULT 3",
    )?;
    ensure_column(
        db,
        "memories",
        "updated_at",
        "updated_at INTEGER NOT NULL DEFAULT 0",
    )?;
    ensure_column(
        db,
        "memories",
        "last_used_at",
        "last_used_at INTEGER NOT NULL DEFAULT 0",
    )?;
    ensure_column(
        db,
        "memories",
        "hit_count",
        "hit_count INTEGER NOT NULL DEFAULT 0",
    )?;
    Ok(())
}

pub(super) fn profile(db: &Connection) -> rusqlite::Result<CloudProfile> {
    db.query_row("SELECT model, base_url FROM profile WHERE id=1", [], |r| {
        let model: String = r.get(0)?;
        let base_url: String = r.get(1)?;
        let base_url = if base_url.trim().is_empty() {
            DEFAULT_BASE_URL.to_string()
        } else {
            base_url
        };
        Ok(CloudProfile { model, base_url })
    })
}

pub(super) fn load_messages(db: &Connection, id: i64, limit: i64) -> rusqlite::Result<Vec<Message>> {
    let mut statement = db.prepare(
        "SELECT id,role,text,had_image,reasoning FROM messages
         WHERE conversation=?1 ORDER BY id DESC LIMIT ?2",
    )?;
    let mut result = statement
        .query_map(params![id, limit], |r| {
            Ok(Message {
                id: r.get(0)?,
                role: r.get(1)?,
                text: r.get(2)?,
                had_image: r.get(3)?,
                reasoning: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    result.reverse();
    Ok(result)
}

pub(super) fn find_conversation(db: &Connection, id: i64) -> rusqlite::Result<Option<i64>> {
    db.query_row("SELECT id FROM conversations WHERE id=?1", [id], |r| {
        r.get(0)
    })
    .optional()
}

pub(super) fn list_conversations(
    db: &Connection,
    query: Option<&str>,
) -> rusqlite::Result<Vec<Conversation>> {
    let trimmed = query.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        let mut statement =
            db.prepare("SELECT id,title FROM conversations ORDER BY updated DESC,id DESC LIMIT 100")?;
        let rows = statement.query_map([], |r| {
            Ok(Conversation {
                id: r.get(0)?,
                title: r.get(1)?,
            })
        })?;
        return rows.collect();
    }
    let escaped = trimmed
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    let mut statement = db.prepare(
        "SELECT DISTINCT c.id, c.title
         FROM conversations c
         LEFT JOIN messages m ON m.conversation = c.id
         WHERE c.title LIKE ?1 ESCAPE '\\' OR m.text LIKE ?1 ESCAPE '\\'
         ORDER BY c.updated DESC, c.id DESC
         LIMIT 100",
    )?;
    let rows = statement.query_map([pattern], |r| {
        Ok(Conversation {
            id: r.get(0)?,
            title: r.get(1)?,
        })
    })?;
    rows.collect()
}

pub(super) fn rename_conversation(db: &Connection, id: i64, title: &str) -> Result<(), String> {
    let normalized = title.trim();
    if normalized.is_empty() || normalized.chars().count() > MAX_TITLE_CHARS {
        return Err("对话标题需要 1 至 64 个字".into());
    }
    let clean = cap(normalized, MAX_TITLE_CHARS);
    let updated = db
        .execute(
            "UPDATE conversations SET title=?1 WHERE id=?2",
            params![clean, id],
        )
        .map_err(db_error)?;
    if updated == 0 {
        return Err("这段对话已经不存在".into());
    }
    Ok(())
}

pub(super) fn delete_conversation(db: &Connection, id: i64) -> Result<(), String> {
    let deleted = db
        .execute("DELETE FROM conversations WHERE id=?1", [id])
        .map_err(db_error)?;
    if deleted == 0 {
        return Err("这段对话已经不存在".into());
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn save_turn(
    db: &mut Connection,
    conversation_id: Option<i64>,
    user: &str,
    assistant: &str,
    memories: &[String],
    had_image: bool,
) -> rusqlite::Result<(i64, Message, Message, Vec<Memory>)> {
    save_turn_with_reasoning(db, conversation_id, user, assistant, "", memories, had_image)
}

pub(super) fn save_turn_with_reasoning(
    db: &mut Connection,
    conversation_id: Option<i64>,
    user: &str,
    assistant: &str,
    reasoning: &str,
    memories: &[String],
    had_image: bool,
) -> rusqlite::Result<(i64, Message, Message, Vec<Memory>)> {
    let tx = db.transaction()?;
    let id = if let Some(id) = conversation_id {
        find_conversation(&tx, id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?
    } else {
        let title = if user.trim().is_empty() {
            "图片对话".to_string()
        } else {
            user.trim().chars().take(38).collect()
        };
        tx.execute(
            "INSERT INTO conversations(title,updated) VALUES (?1,unixepoch())",
            [title],
        )?;
        tx.last_insert_rowid()
    };
    let insert = |role: &str, text: &str, image: bool, reason: &str| -> rusqlite::Result<Message> {
        tx.execute(
            "INSERT INTO messages(conversation,role,text,had_image,reasoning) VALUES (?1,?2,?3,?4,?5)",
            params![id, role, text, image, reason],
        )?;
        Ok(Message {
            id: tx.last_insert_rowid(),
            role: role.to_string(),
            text: text.to_string(),
            had_image: image,
            reasoning: reason.to_string(),
        })
    };
    let user_msg = insert("user", user, had_image, "")?;
    let assistant_msg = insert("assistant", assistant, false, reasoning)?;
    tx.execute(
        "UPDATE conversations SET updated=unixepoch() WHERE id=?1",
        [id],
    )?;
    let mut added = Vec::new();
    // 只给真正新的记忆腾位置：模型常把已经记过的话再报一遍，
    // 以前先按条数淘汰再 INSERT OR IGNORE，满 300 条时每重复一次就白白删掉一条旧记忆。
    let mut valid_memories: Vec<&str> = Vec::new();
    for text in memories.iter().take(2).filter_map(|text| check_memory(text).ok()) {
        let known: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM memories WHERE text=?1)",
            [text],
            |r| r.get(0),
        )?;
        if !known && !valid_memories.contains(&text) {
            valid_memories.push(text);
        }
    }
    if !valid_memories.is_empty() {
        evict_memories_if_needed(&tx, valid_memories.len())?;
    }
    for text in valid_memories {
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO memories(text,origin,category,importance,updated_at,last_used_at,hit_count)
             VALUES (?1,'chat','companion',3,unixepoch(),unixepoch(),0)",
            params![text],
        )?;
        if inserted > 0 {
            added.push(Memory {
                id: tx.last_insert_rowid(),
                text: text.to_string(),
                category: "companion".to_string(),
                importance: 3,
                hit_count: 0,
            });
        }
    }
    tx.commit()?;
    Ok((id, user_msg, assistant_msg, added))
}
