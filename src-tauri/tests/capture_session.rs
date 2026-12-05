use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use polakapi_lib::db::{apply_event, CaptureEvent, Db};
use serde_json::{json, Value};

fn capture(db_path: &Path, event: Value) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_polakapi"))
        .arg("capture")
        .env("POLAKAPI_DB_PATH", db_path)
        .env("POLAKAPI_LOG_PATH", db_path.with_extension("log"))
        .env("POLAKAPI_PTY_ID", "pty-1")
        .env("POLAKAPI_CLI", "codex")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(event.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(
        output.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn session_end_capture_closes_only_its_terminal_session() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("polakapi.db");
    capture(
        &path,
        json!({
            "hook_event_name": "SessionStart",
            "session_id": "codex-session",
            "cwd": dir.path(),
        }),
    );
    let db = Db::open(&path).unwrap();
    apply_event(
        &db,
        &CaptureEvent::SessionStart {
            pty_id: "pty-2".to_string(),
            cli: "claude".to_string(),
            cli_session_id: Some("other-session".to_string()),
            cwd: None,
        },
    )
    .unwrap();
    assert!(db.agent_for_pty("pty-1").unwrap().is_some());

    capture(&path, json!({ "hook_event_name": "SessionEnd" }));

    assert_eq!(db.agent_for_pty("pty-1").unwrap(), None);
    assert_eq!(
        db.agent_for_pty("pty-2").unwrap(),
        Some(("claude".to_string(), None))
    );
    let log = std::fs::read_to_string(path.with_extension("log")).unwrap();
    assert!(log.contains("event=session-end"));
}

fn capture_raw(db_path: Option<&Path>, pty_id: Option<&str>, event: Value) -> (String, String) {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_polakapi"));
    cmd.arg("capture")
        .env_remove("POLAKAPI_CLI")
        .env_remove("POLAKAPI_DB_PATH")
        .env_remove("POLAKAPI_PTY_ID")
        .env_remove("POLAKAPI_LOG_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(db_path) = db_path {
        cmd.env("POLAKAPI_DB_PATH", db_path)
            .env("POLAKAPI_LOG_PATH", db_path.with_extension("log"));
    }
    if let Some(pty_id) = pty_id {
        cmd.env("POLAKAPI_PTY_ID", pty_id);
    }
    let mut child = cmd.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(event.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    (
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
fn antigravity_capture_emits_json_and_queues_notification_events() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("polakapi.db");
    let cli_transcript = dir
        .path()
        .join(".gemini/antigravity-cli/brain/conv-1/transcript.jsonl");
    let ide_transcript = dir
        .path()
        .join(".gemini/antigravity-ide/brain/conv-2/transcript.jsonl");

    let (stdout, stderr) = capture_raw(
        Some(&db_path),
        Some("pty-agy"),
        json!({
            "hookEventName": "SessionStart",
            "conversationId": "conv-1",
            "cwd": dir.path(),
            "transcriptPath": cli_transcript,
        }),
    );
    assert!(stderr.is_empty(), "{stderr}");
    assert_eq!(serde_json::from_str::<Value>(&stdout).unwrap(), json!({}));
    assert_eq!(
        polakapi_lib::db::agent_session::current(&db_path, "pty-agy").as_deref(),
        Some("conv-1")
    );

    let (stdout, stderr) = capture_raw(
        Some(&db_path),
        Some("pty-agy"),
        json!({
            "hookEventName": "PreInvocation",
            "conversationId": "conv-1",
            "transcriptPath": cli_transcript,
        }),
    );
    assert!(stderr.is_empty(), "{stderr}");
    assert_eq!(serde_json::from_str::<Value>(&stdout).unwrap(), json!({}));

    for fully_idle in [false, true] {
        let (stdout, stderr) = capture_raw(
            Some(&db_path),
            Some("pty-agy"),
            json!({
                "hookEventName": "Stop",
                "conversationId": "conv-1",
                "terminationReason": "NO_TOOL_CALL",
                "fullyIdle": fully_idle,
                "transcriptPath": cli_transcript,
            }),
        );
        assert!(stderr.is_empty(), "{stderr}");
        assert_eq!(
            serde_json::from_str::<Value>(&stdout).unwrap(),
            json!({ "decision": "allow" })
        );
        let finished: i64 = rusqlite::Connection::open(&db_path)
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM notification_events WHERE kind = 'finished'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(finished, i64::from(fully_idle));
    }

    let (stdout, stderr) = capture_raw(
        Some(&db_path),
        Some("pty-agy"),
        json!({
            "hookEventName": "Stop",
            "conversationId": "conv-1",
            "terminationReason": "USER_CANCELED",
            "fullyIdle": false,
            "transcriptPath": cli_transcript,
        }),
    );
    assert!(stderr.is_empty(), "{stderr}");
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).unwrap(),
        json!({ "decision": "allow" })
    );

    // Non-CLI Antigravity surfaces and runs outside polakapi emit valid JSON with no side effects.
    let (stdout, stderr) = capture_raw(
        Some(&db_path),
        Some("pty-agy"),
        json!({
            "hookEventName": "Stop",
            "conversationId": "conv-2",
            "terminationReason": "NO_TOOL_CALL",
            "transcriptPath": ide_transcript,
        }),
    );
    assert!(stderr.is_empty(), "{stderr}");
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).unwrap(),
        json!({ "decision": "allow" })
    );

    let (stdout, stderr) = capture_raw(
        None,
        None,
        json!({
            "hookEventName": "Stop",
            "conversationId": "conv-3",
            "terminationReason": "NO_TOOL_CALL",
            "transcriptPath": cli_transcript,
        }),
    );
    assert!(stderr.is_empty(), "{stderr}");
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).unwrap(),
        json!({ "decision": "allow" })
    );

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let mut stmt = conn
        .prepare("SELECT pty_id, kind, cli FROM notification_events ORDER BY id")
        .unwrap();
    let rows: Vec<(String, String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            (
                "pty-agy".to_string(),
                "started".to_string(),
                "agy".to_string()
            ),
            (
                "pty-agy".to_string(),
                "finished".to_string(),
                "agy".to_string()
            ),
            (
                "pty-agy".to_string(),
                "ended".to_string(),
                "agy".to_string()
            ),
        ]
    );
}
