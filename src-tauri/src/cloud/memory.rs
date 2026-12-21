use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub(super) const MAX_MEMORY_CHARS: usize = 240;
pub(super) const MAX_STORED_MEMORIES: usize = 300;

#[derive(Serialize, Deserialize)]
pub struct Memory {
    pub id: i64,
    pub text: String,
    #[serde(default)]
    pub category: String,
    #[serde(default = "default_importance")]
    pub importance: i64,
    #[serde(default)]
    pub hit_count: i64,
}

#[derive(Deserialize)]
pub struct MemoryEdit {
    pub id: Option<i64>,
    pub text: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub importance: Option<i64>,
}

fn default_importance() -> i64 {
    3
}

fn is_stopword_char(ch: char) -> bool {
    matches!(
        ch,
        '的' | '了'
            | '在'
            | '是'
            | '我'
            | '你'
            | '他'
            | '她'
            | '它'
            | '吗'
            | '呢'
            | '啊'
            | '吧'
            | '着'
            | '也'
            | '和'
            | '与'
            | '或'
            | '就'
            | '都'
            | '还'
            | '很'
            | '不'
            | '有'
            | '这'
            | '那'
            | '个'
            | '么'
            | '呀'
    )
}

fn is_stopword_token(token: &str) -> bool {
    matches!(
        token,
        "the" | "is" | "are" | "was" | "were" | "am" | "to" | "of" | "in" | "on" | "at"
            | "for" | "and" | "or" | "with" | "this" | "that" | "can" | "you" | "my"
    )
}

fn term_frequencies(text: &str) -> HashMap<String, usize> {
    let lower = text.to_lowercase();
    let mut tf: HashMap<String, usize> = HashMap::new();
    for word in lower.split(|c: char| !c.is_alphanumeric()) {
        if word.len() > 1 && word.is_ascii() && !is_stopword_token(word) {
            *tf.entry(word.to_owned()).or_insert(0) += 1;
        }
    }
    let chars: Vec<char> = lower.chars().collect();
    for pair in chars.windows(2) {
        if !pair.iter().all(|c| c.is_alphanumeric()) {
            continue;
        }
        if pair.iter().all(|c| is_stopword_char(*c)) {
            continue;
        }
        let gram: String = pair.iter().collect();
        *tf.entry(gram).or_insert(0) += 1;
    }
    tf
}

pub(super) fn check_memory(text: &str) -> Result<&str, String> {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > MAX_MEMORY_CHARS {
        return Err("记忆内容需要 1 至 240 个字".into());
    }
    Ok(text)
}

pub(super) fn list_memories(db: &Connection) -> rusqlite::Result<Vec<Memory>> {
    let mut statement = db.prepare(
        "SELECT id,text,category,importance,hit_count
         FROM memories ORDER BY id DESC LIMIT ?1",
    )?;
    let rows = statement.query_map([MAX_STORED_MEMORIES as i64], |r| {
        Ok(Memory {
            id: r.get(0)?,
            text: r.get(1)?,
            category: r.get(2)?,
            importance: r.get(3)?,
            hit_count: r.get(4)?,
        })
    })?;
    rows.collect()
}

pub(super) fn evict_memories_if_needed(db: &Connection, incoming: usize) -> rusqlite::Result<()> {
    if incoming == 0 {
        return Ok(());
    }
    let current: i64 = db.query_row("SELECT COUNT(*) FROM memories", [], |r| r.get(0))?;
    let cap = MAX_STORED_MEMORIES as i64;
    let target_total = current + incoming as i64;
    if target_total > cap {
        let excess = target_total - cap;
        // 用户亲手写/改过的记忆（origin='manual'）最后才动：先淘汰小黑自己从聊天里记下的，
        // 同一类里再按重要度、最近使用、命中次数排。
        db.execute(
            "DELETE FROM memories
             WHERE id IN (
               SELECT id FROM memories
               ORDER BY CASE origin WHEN 'manual' THEN 1 ELSE 0 END ASC,
                        importance ASC, last_used_at ASC, hit_count ASC, updated_at ASC, id ASC
               LIMIT ?1
             )",
            [excess],
        )?;
    }
    Ok(())
}

pub(super) fn store_memory_with_meta(
    db: &Connection,
    text: &str,
    category: Option<&str>,
    importance: Option<i64>,
) -> rusqlite::Result<Memory> {
    let cat = category
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("manual")
        .chars()
        .take(24)
        .collect::<String>();
    let imp = importance.unwrap_or(3).clamp(1, 5);
    let existing_id: Option<i64> = db
        .query_row("SELECT id FROM memories WHERE text=?1", [text], |r| r.get(0))
        .ok();
    if let Some(id) = existing_id {
        return db.query_row(
            "SELECT id,text,category,importance,hit_count FROM memories WHERE id=?1",
            [id],
            |r| {
                Ok(Memory {
                    id: r.get(0)?,
                    text: r.get(1)?,
                    category: r.get(2)?,
                    importance: r.get(3)?,
                    hit_count: r.get(4)?,
                })
            },
        );
    }
    evict_memories_if_needed(db, 1)?;
    db.execute(
        "INSERT OR IGNORE INTO memories(text,origin,category,importance,updated_at,last_used_at,hit_count)
         VALUES (?1,'manual',?2,?3,unixepoch(),unixepoch(),0)",
        params![text, cat, imp],
    )?;
    db.query_row(
        "SELECT id,text,category,importance,hit_count FROM memories WHERE text=?1",
        [text],
        |r| {
            Ok(Memory {
                id: r.get(0)?,
                text: r.get(1)?,
                category: r.get(2)?,
                importance: r.get(3)?,
                hit_count: r.get(4)?,
            })
        },
    )
}

/// 用户在设置里改一条记忆。改成和另一条一模一样的文字时给出明白的提示，
/// 而不是笼统的“无法读写聊天记录”。
pub(super) fn update_memory_text(db: &Connection, id: i64, text: &str) -> Result<Memory, String> {
    let duplicate: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM memories WHERE text=?1 AND id<>?2)",
            params![text, id],
            |r| r.get(0),
        )
        .map_err(|_| "无法读取或写入小黑的聊天记录".to_string())?;
    if duplicate {
        return Err("已经有一条一模一样的记忆了".into());
    }
    let count = db
        .execute(
            "UPDATE memories SET text=?1,origin='manual',updated_at=unixepoch() WHERE id=?2",
            params![text, id],
        )
        .map_err(|_| "无法读取或写入小黑的聊天记录".to_string())?;
    if count == 0 {
        return Err("这条记忆已经不存在".into());
    }
    db.query_row(
        "SELECT id,text,category,importance,hit_count FROM memories WHERE id=?1",
        [id],
        |r| {
            Ok(Memory {
                id: r.get(0)?,
                text: r.get(1)?,
                category: r.get(2)?,
                importance: r.get(3)?,
                hit_count: r.get(4)?,
            })
        },
    )
    .map_err(|_| "无法读取或写入小黑的聊天记录".to_string())
}

#[cfg(test)]
pub(super) fn store_memory(db: &Connection, text: &str) -> rusqlite::Result<i64> {
    Ok(store_memory_with_meta(db, text, None, None)?.id)
}

pub(super) fn relevant_memories(db: &Connection, query: &str) -> rusqlite::Result<Vec<Memory>> {
    let query_tf = term_frequencies(query);
    let query_terms: HashSet<&String> = query_tf.keys().collect();

    let mut matches: Vec<(i64, usize, Memory)> = list_memories(db)?
        .into_iter()
        .map(|m| {
            let mem_tf = term_frequencies(&m.text);
            let mut overlap = 0usize;
            for (term, count) in &mem_tf {
                if query_terms.contains(term) {
                    let q_count = query_tf.get(term).copied().unwrap_or(1);
                    overlap += (*count).min(q_count) * 10 + 90;
                }
            }
            let weighted = if overlap > 0 {
                (overlap as i64) + m.importance.clamp(1, 5) * 12 + m.hit_count.min(20) * 2
            } else {
                0
            };
            (weighted, overlap, m)
        })
        .collect();

    matches.sort_by(|(sa, _, ma), (sb, _, mb)| {
        sb.cmp(sa)
            .then_with(|| mb.importance.cmp(&ma.importance))
            .then_with(|| mb.id.cmp(&ma.id))
    });

    let selected: Vec<(usize, Memory)> = matches
        .into_iter()
        .enumerate()
        .filter(|(i, (score, _, _))| *score > 0 || *i == 0)
        .take(6)
        .map(|(_, (_, overlap, m))| (overlap, m))
        .collect();

    for (overlap, mem) in &selected {
        if *overlap > 0 {
            let _ = db.execute(
                "UPDATE memories SET hit_count = hit_count + 1, last_used_at = unixepoch() WHERE id = ?1",
                [mem.id],
            );
        }
    }

    Ok(selected.into_iter().map(|(_, m)| m).collect())
}
