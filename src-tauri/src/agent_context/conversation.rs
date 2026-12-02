use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use crate::{db::Db, platform_command, pty::PtyStore};

#[derive(Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    session_id: String,
    offset: u64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Message {
    role: String,
    text: String,
}

#[derive(Serialize)]
pub struct Page {
    cursor: Cursor,
    reset: bool,
    more: bool,
    turns: Vec<Message>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionFile {
    pid: u32,
    session_id: String,
    cwd: String,
}

fn registry_entry(root: &Path, pid: u32) -> Option<SessionFile> {
    let file = File::open(root.join("sessions").join(format!("{pid}.json"))).ok()?;
    serde_json::from_reader::<_, SessionFile>(file.take(64 * 1024))
        .ok()
        .filter(|entry| entry.pid == pid && uuid::Uuid::parse_str(&entry.session_id).is_ok())
}

fn config_root() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| platform_command::user_home_dir().map(|home| home.join(".claude")))
}

#[tauri::command]
pub async fn claude_conversation(
    store: State<'_, Arc<PtyStore>>,
    db: State<'_, Mutex<Db>>,
    pty_id: String,
    cursor: Option<Cursor>,
) -> Result<Option<Page>, String> {
    let Some(session) = store
        .session(&pty_id)
        .filter(|s| s.cli.as_deref() == Some("claude"))
    else {
        return Ok(None);
    };
    let pid = session.child.lock().process_id();
    let bound = super::current_session(&pty_id, &db);
    tauri::async_runtime::spawn_blocking(move || {
        let root = config_root()?;
        let (id, cwd) = pid
            .and_then(|pid| registry_entry(&root, pid))
            .map(|entry| (entry.session_id, entry.cwd))
            .or_else(|| {
                Some((
                    uuid::Uuid::parse_str(bound.as_deref()?).ok()?.to_string(),
                    session.cwd.clone()?,
                ))
            })?;
        let path = root
            .join("projects")
            .join(super::cwd_slug(&cwd))
            .join(format!("{id}.jsonl"));
        read_page(&path, id, cursor)
    })
    .await
    .map_err(|error| error.to_string())
}

fn read_page(path: &Path, session_id: String, cursor: Option<Cursor>) -> Option<Page> {
    let mut file = File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let previous = cursor.filter(|c| c.session_id == session_id && c.offset <= length);
    let start = previous.as_ref().map_or(0, |c| c.offset);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut input = BufReader::new(file);
    let mut offset = start;
    let mut turns = Vec::new();
    let mut line = Vec::new();
    while offset < length && offset - start < 1024 * 1024 {
        line.clear();
        // Tool results and inline images can be much larger than a page of chat.
        let bytes = input
            .by_ref()
            .take(2 * 1024 * 1024)
            .read_until(b'\n', &mut line)
            .ok()? as u64;
        if !line.ends_with(b"\n") {
            if bytes < 2 * 1024 * 1024 {
                break;
            }
            let skipped = input.skip_until(b'\n').ok()? as u64;
            if skipped == 0 {
                break;
            }
            offset += bytes + skipped;
            continue;
        }
        offset += bytes;
        if let Ok(record) = serde_json::from_slice::<Value>(&line) {
            if let Some(message) = message(&record) {
                turns.push(message);
            }
        }
    }
    Some(Page {
        reset: previous.is_none(),
        more: offset < length && offset - start >= 1024 * 1024,
        cursor: Cursor { session_id, offset },
        turns,
    })
}

fn message(record: &Value) -> Option<Message> {
    let role = record.get("type")?.as_str()?;
    if !matches!(role, "user" | "assistant")
        || ["isMeta", "isSidechain", "isCompactSummary"]
            .iter()
            .any(|key| record.get(key).and_then(Value::as_bool) == Some(true))
    {
        return None;
    }
    let content = record.pointer("/message/content")?;
    let text = match content.as_str() {
        Some(text) => text.to_string(),
        None => content
            .as_array()?
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n\n"),
    };
    if text.is_empty()
        || (role == "user"
            && (text.starts_with("<system-reminder>")
                || text.starts_with("<local-command-")
                || text.starts_with("<command-name>")))
    {
        return None;
    }
    Some(Message {
        role: role.to_string(),
        text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn finds_only_the_session_registered_to_the_pane_process() {
        let root = tempfile::tempdir().unwrap();
        let sessions = root.path().join("sessions");
        std::fs::create_dir(&sessions).unwrap();
        for pid in [101, 102] {
            let session_id = uuid::Uuid::new_v4().to_string();
            let record = serde_json::json!({"pid": pid, "sessionId": session_id, "cwd": "/shared"});
            std::fs::write(sessions.join(format!("{pid}.json")), record.to_string()).unwrap();
            assert_eq!(
                registry_entry(root.path(), pid).unwrap().session_id,
                session_id
            );
        }
        assert!(registry_entry(root.path(), 103).is_none());
    }

    #[test]
    fn reads_complete_turns_incrementally_and_resets_for_a_different_session() {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        writeln!(f, r#"{{"type":"user","message":{{"content":"one"}}}}"#).unwrap();
        write!(
            f,
            r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":"two"}}]}}}}"#
        )
        .unwrap();
        let first = read_page(f.path(), "A".into(), None).unwrap();
        assert!(first.reset);
        assert_eq!(first.turns.len(), 1);
        writeln!(f).unwrap();
        writeln!(f, r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","content":"private"}}]}}}}"#).unwrap();
        let next = read_page(f.path(), "A".into(), Some(first.cursor)).unwrap();
        assert!(!next.reset);
        assert_eq!(
            next.turns,
            [Message {
                role: "assistant".into(),
                text: "two".into()
            }]
        );
        let reset = read_page(f.path(), "B".into(), Some(next.cursor)).unwrap();
        assert!(reset.reset);
        assert_eq!(reset.turns.len(), 2);
    }
}
