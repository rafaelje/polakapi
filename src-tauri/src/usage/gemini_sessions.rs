use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use super::file_cache::FileCache;
use super::time::{as_u64, date_from_iso, unknown_date};
use super::{home_dir, TokenTotals};

// Gemini CLI chat recordings: ~/.gemini/tmp/<project>/chats/.
//   - <= v0.38 writes one JSON document per session (`session-*.json`) with a
//     `messages` array, rewritten in full on every change.
//   - >= v0.39 appends JSONL (`session-*.jsonl`, subagents in
//     `chats/<parent>/<id>.jsonl`): a metadata line, then message records that
//     are re-appended whenever they change, plus `$set` / `$patch` /
//     `$rewindTo` control lines.
// Only `type: "gemini"` messages carry `tokens`. Resuming a legacy session
// copies its messages into a new .jsonl next to the old .json, so messages are
// deduplicated by (sessionId, message id) across all files.
//
// Token mapping: `input` (promptTokenCount) includes `cached`; `output`
// (candidates) excludes `thoughts`; `tool` is extra prompt input. With this
// mapping the recomputed total equals Gemini's `totalTokenCount`.

type MessageKey = (String, String);
/// The messages one session file ends up with, each with its day and tokens.
type FileMessages = Vec<(MessageKey, (String, TokenTotals))>;

pub(super) fn collect_gemini_from_default() -> Result<BTreeMap<String, TokenTotals>, String> {
    static CACHE: OnceLock<Mutex<FileCache<FileMessages>>> = OnceLock::new();
    let home = match std::env::var_os("GEMINI_CLI_HOME").filter(|v| !v.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => home_dir()?,
    };
    let mut cache = CACHE.get_or_init(Default::default).lock();
    gemini_from_dir(&home.join(".gemini/tmp"), &mut cache)
}

#[cfg(test)]
pub(crate) fn collect_gemini_from_dir(
    root: &Path,
) -> Result<BTreeMap<String, TokenTotals>, String> {
    gemini_from_dir(root, &mut FileCache::default())
}

fn gemini_from_dir(
    root: &Path,
    cache: &mut FileCache<FileMessages>,
) -> Result<BTreeMap<String, TokenTotals>, String> {
    if !root.exists() {
        return Ok(BTreeMap::new());
    }
    let projects = std::fs::read_dir(root)
        .map_err(|error| format!("could not read {}: {error}", root.display()))?;
    let mut files = Vec::new();
    for project in projects.flatten() {
        let chats = project.path().join("chats");
        if chats.is_dir() {
            collect_session_files(&chats, true, &mut files);
        }
    }
    cache.sync(&files, |_| true, parse_session_file);
    // A message copied into a later file replaces the earlier copy.
    let mut messages: HashMap<&MessageKey, &(String, TokenTotals)> = HashMap::new();
    for (file, _) in cache.values(&files) {
        for (key, message) in file {
            messages.insert(key, message);
        }
    }
    let mut days: BTreeMap<String, TokenTotals> = BTreeMap::new();
    for (date, tokens) in messages.into_values() {
        days.entry(date.clone()).or_default().add(tokens);
    }
    Ok(days)
}

fn collect_session_files(dir: &Path, top_level: bool, files: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_dir() {
            if top_level {
                collect_session_files(&path, false, files);
            }
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let wanted = if top_level {
            name.starts_with("session-") && (name.ends_with(".json") || name.ends_with(".jsonl"))
        } else {
            name.ends_with(".jsonl")
        };
        if wanted {
            files.push(path);
        }
    }
}

fn parse_session_file(path: &Path) -> FileMessages {
    let mut messages = HashMap::new();
    read_session_file(path, &mut messages);
    messages.into_iter().collect()
}

fn read_session_file(path: &Path, messages: &mut HashMap<MessageKey, (String, TokenTotals)>) {
    let Ok(contents) = std::fs::read_to_string(path) else {
        return;
    };
    let fallback_session = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();

    if let Ok(document) = serde_json::from_str::<Value>(&contents) {
        if let Some(list) = document.get("messages").and_then(Value::as_array) {
            let session = session_id(&document).unwrap_or(fallback_session);
            for message in list {
                record_message(&session, message, messages);
            }
            return;
        }
    }

    let mut session = fallback_session;
    for line in contents.lines() {
        // The last line may be half-written while the CLI is appending.
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(set) = record.get("$set") {
            if let Some(list) = set.get("messages").and_then(Value::as_array) {
                for message in list {
                    record_message(&session, message, messages);
                }
            }
            continue;
        }
        if record.get("id").is_some() && record.get("type").is_some() {
            record_message(&session, &record, messages);
        } else if let Some(id) = session_id(&record) {
            session = id;
        }
    }
}

fn session_id(value: &Value) -> Option<String> {
    value
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

fn record_message(
    session: &str,
    message: &Value,
    messages: &mut HashMap<MessageKey, (String, TokenTotals)>,
) {
    if message.get("type").and_then(Value::as_str) != Some("gemini") {
        return;
    }
    // Records written before the usage metadata arrived have null tokens; a
    // later copy of the same message carries them.
    let Some(tokens) = message.get("tokens").filter(|t| t.is_object()) else {
        return;
    };
    let Some(id) = message.get("id").and_then(Value::as_str) else {
        return;
    };
    let date = message
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(date_from_iso)
        .unwrap_or_else(unknown_date);
    messages.insert(
        (session.to_string(), id.to_string()),
        (date, gemini_tokens(tokens)),
    );
}

pub(crate) fn gemini_tokens(tokens: &Value) -> TokenTotals {
    let prompt = as_u64(tokens.get("input"));
    let cached = as_u64(tokens.get("cached"));
    let thoughts = as_u64(tokens.get("thoughts"));
    let mut totals = TokenTotals {
        input: prompt
            .saturating_sub(cached)
            .saturating_add(as_u64(tokens.get("tool"))),
        output: as_u64(tokens.get("output")).saturating_add(thoughts),
        cache_read: cached,
        cache_write: 0,
        reasoning: thoughts,
        total: 0,
    };
    totals.recompute_total();
    totals
}
