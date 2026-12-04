use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use super::{
    conversation_codex,
    conversation_events::{self, Message},
    conversation_settings::Settings,
};
use crate::{db::Db, platform_command, pty::PtyStore};

#[derive(Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    session_id: String,
    offset: u64,
    #[serde(default)]
    user_event: Option<String>,
}

#[derive(Serialize)]
pub struct Page {
    cursor: Cursor,
    reset: bool,
    more: bool,
    turns: Vec<Message>,
    settings: Settings,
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
pub async fn agent_conversation(
    store: State<'_, Arc<PtyStore>>,
    db: State<'_, Mutex<Db>>,
    pty_id: String,
    cursor: Option<Cursor>,
    codex_title: Option<String>,
) -> Result<Option<Page>, String> {
    let Some(session) = store
        .session(&pty_id)
        .filter(|s| matches!(s.cli.as_deref(), Some("claude" | "codex")))
    else {
        return Ok(None);
    };
    let pid = session.child.lock().process_id();
    let bound = (session.cli.as_deref() == Some("claude"))
        .then(|| super::current_session(&pty_id, &db))
        .flatten();
    tauri::async_runtime::spawn_blocking(move || {
        if session.cli.as_deref() == Some("codex") {
            let (id, path) =
                conversation_codex::source(codex_title.as_deref()?, session.cwd.as_deref()?)?;
            return read_page(&path, id, cursor, true);
        }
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
        read_page(&path, id, cursor, false)
    })
    .await
    .map_err(|error| error.to_string())
}

fn read_page(path: &Path, session_id: String, cursor: Option<Cursor>, codex: bool) -> Option<Page> {
    let mut file = File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let previous = cursor.filter(|c| c.session_id == session_id && c.offset <= length);
    let start = previous.as_ref().map_or(0, |c| c.offset);
    let mut user_event = previous.as_ref().and_then(|c| c.user_event.clone());
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut input = BufReader::new(file);
    let mut offset = start;
    let mut turns = Vec::new();
    let mut settings = Settings::default();
    let mut line = Vec::new();
    while offset < length && offset - start < 1024 * 1024 {
        line.clear();
        let bytes = input
            .by_ref()
            .take(2 * 1024 * 1024)
            .read_until(b'\n', &mut line)
            .ok()? as u64;
        if !line.ends_with(b"\n") {
            if bytes < 2 * 1024 * 1024 {
                break;
            }
            let Some(skipped) = skip_line(&mut input) else {
                break;
            };
            offset += bytes + skipped;
            continue;
        }
        offset += bytes;
        if let Ok(record) = serde_json::from_slice::<Value>(&line) {
            settings.observe(&record, codex);
            if codex {
                conversation_events::codex(&record, &mut turns, &mut user_event);
            } else {
                conversation_events::claude(&record, &mut turns);
            }
        }
    }
    Some(Page {
        reset: previous.is_none(),
        more: offset < length && offset - start >= 1024 * 1024,
        cursor: Cursor {
            session_id,
            offset,
            user_event,
        },
        turns,
        settings,
    })
}

fn skip_line(input: &mut impl BufRead) -> Option<u64> {
    let mut skipped = 0;
    loop {
        let buffer = input.fill_buf().ok()?;
        if buffer.is_empty() {
            return None;
        }
        let (used, done) = buffer
            .iter()
            .position(|&b| b == b'\n')
            .map_or((buffer.len(), false), |end| (end + 1, true));
        input.consume(used);
        skipped += used as u64;
        if done {
            return Some(skipped);
        }
    }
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
        let first = read_page(f.path(), "A".into(), None, false).unwrap();
        assert!(first.reset);
        assert_eq!(first.turns.len(), 1);
        writeln!(f).unwrap();
        writeln!(f, r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","content":"private"}}]}}}}"#).unwrap();
        let next = read_page(f.path(), "A".into(), Some(first.cursor), false).unwrap();
        assert!(!next.reset);
        assert_eq!(next.turns.len(), 2);
        assert_eq!(next.turns[0].role, "assistant");
        assert_eq!(next.turns[0].text, "two");
        assert_eq!(next.turns[1].role, "tool-result");
        let reset = read_page(f.path(), "B".into(), Some(next.cursor), false).unwrap();
        assert!(reset.reset);
        assert_eq!(reset.turns.len(), 3);
    }

    #[test]
    fn waits_for_an_oversized_record_to_finish_before_skipping_it() {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        write!(f, "{}", "x".repeat(3 * 1024 * 1024)).unwrap();
        let partial = read_page(f.path(), "A".into(), None, false).unwrap();
        assert_eq!(partial.cursor.offset, 0);
        writeln!(f).unwrap();
        writeln!(f, r#"{{"type":"user","message":{{"content":"after"}}}}"#).unwrap();
        let skipped = read_page(f.path(), "A".into(), Some(partial.cursor), false).unwrap();
        assert!(skipped.turns.is_empty() && skipped.more);
        let next = read_page(f.path(), "A".into(), Some(skipped.cursor), false).unwrap();
        assert_eq!(next.turns.len(), 1);
        assert_eq!(next.turns[0].text, "after");
    }
}
