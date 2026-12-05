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

#[test]
fn antigravity_capture_records_cli_sessions_and_queues_notifications_with_json_replies() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("polakapi.db");
    let transcript = dir
        .path()
        .join(".gemini/antigravity-cli/brain/conv-1/transcript.jsonl");
    let send = |event: Value, with_pty: bool| -> Value {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_polakapi"));
        cmd.arg("capture").current_dir(dir.path());
        if with_pty {
            cmd.env("POLAKAPI_DB_PATH", &db_path)
                .env("POLAKAPI_LOG_PATH", db_path.with_extension("log"))
                .env("POLAKAPI_PTY_ID", "agy-pty")
                .env_remove("POLAKAPI_CLI");
        } else {
            cmd.env_remove("POLAKAPI_DB_PATH")
                .env_remove("POLAKAPI_PTY_ID")
                .env_remove("POLAKAPI_CLI");
        }
        let mut child = cmd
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
        serde_json::from_slice(&output.stdout).unwrap()
    };

    assert_eq!(
        send(
            json!({ "hookEventName": "Stop", "terminationReason": "NO_TOOL_CALL" }),
            false
        ),
        json!({ "decision": "allow" })
    );
    assert!(!db_path.exists());

    assert_eq!(
        send(
            json!({
                "hookEventName": "SessionStart",
                "conversationId": "conv-1",
                "transcriptPath": transcript,
                "cwd": dir.path(),
            }),
            true
        ),
        json!({})
    );
    assert_eq!(
        polakapi_lib::db::agent_session::current(&db_path, "agy-pty").as_deref(),
        Some("conv-1")
    );

    assert_eq!(
        send(
            json!({
                "hookEventName": "PreInvocation",
                "conversationId": "conv-resumed-in-shell",
                "workspacePaths": [dir.path()],
                "transcriptPath": transcript,
            }),
            true
        ),
        json!({})
    );
    assert_eq!(
        Db::open(&db_path)
            .unwrap()
            .agent_for_pty("agy-pty")
            .unwrap(),
        Some((
            "agy".to_string(),
            Some(dir.path().to_string_lossy().into_owned())
        ))
    );
    assert_eq!(
        send(
            json!({
                "hookEventName": "Stop",
                "conversationId": "conv-1",
                "transcriptPath": transcript,
                "terminationReason": "NO_TOOL_CALL",
            }),
            true
        ),
        json!({ "decision": "allow" })
    );
    assert_eq!(
        send(
            json!({
                "hookEventName": "Stop",
                "conversationId": "ide-conv",
                "transcriptPath": dir.path().join(".gemini/antigravity-ide/brain/ide-conv/transcript.jsonl"),
                "terminationReason": "NO_TOOL_CALL",
            }),
            true
        ),
        json!({ "decision": "allow" })
    );
    assert_eq!(
        send(
            json!({
                "hookEventName": "Stop",
                "conversationId": "conv-1",
                "transcriptPath": transcript,
                "terminationReason": "USER_CANCELED",
            }),
            true
        ),
        json!({ "decision": "allow" })
    );

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let mut stmt = conn
        .prepare("SELECT pty_id, kind, cli FROM notification_events ORDER BY id")
        .unwrap();
    let rows: Vec<(String, String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            ("agy-pty".into(), "started".into(), "agy".into()),
            ("agy-pty".into(), "finished".into(), "agy".into()),
            ("agy-pty".into(), "ended".into(), "agy".into()),
        ]
    );
}
