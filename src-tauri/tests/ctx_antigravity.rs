use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use polakapi_lib::db::agent_session;
use serde_json::{json, Value};

fn environment(command: &mut Command, root: &Path) {
    command
        .env("POLAKAPI_PTY_ID", "agy-terminal")
        .env("POLAKAPI_DB_PATH", root.join("polakapi.db"))
        .env("POLAKAPI_LOG_PATH", root.join("polakapi.log"))
        .env("POLAKAPI_CTX_CONFIG", root.join("context-mode.json"))
        .env("POLAKAPI_PROJECT_DIR", root)
        .env_remove("POLAKAPI_CLI")
        .current_dir(root);
}

fn hook(root: &Path, event: Value) -> Value {
    let mut command = Command::new(env!("CARGO_BIN_EXE_polakapi"));
    environment(&mut command, root);
    let mut child = command
        .args(["ctx-hook", "--for", "agy"])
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
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn config(root: &Path) {
    std::fs::write(
        root.join("context-mode.json"),
        json!({ "preferences": {
        "enabled": true, "clis": { "agy": true }, "storage": "project",
        "bypassKb": 0, "externalizeKb": 1,
    } })
        .to_string(),
    )
    .unwrap();
}

fn event(root: &Path, name: &str, conversation: &str) -> Value {
    json!({
        "hookEventName": name, "conversationId": conversation, "cwd": root,
        "transcriptPath": root.join(".gemini/antigravity-cli/brain").join(conversation).join("transcript.jsonl"),
    })
}

#[test]
fn native_session_start_registers_the_conversation_of_a_shell_pane() {
    let root = tempfile::tempdir().unwrap();
    config(root.path());
    for conversation in ["first", "second"] {
        let reply = hook(
            root.path(),
            event(root.path(), "SessionStart", conversation),
        );
        assert!(reply["injectSteps"][0]["systemMessage"]["systemMessage"]
            .as_str()
            .unwrap()
            .contains("ctx search"));
        assert_eq!(
            agent_session::current(&root.path().join("polakapi.db"), "agy-terminal").as_deref(),
            Some(conversation)
        );
    }
    let mut other_surface = event(root.path(), "SessionStart", "ide-conversation");
    other_surface["transcriptPath"] = json!(root
        .path()
        .join(".gemini/antigravity-ide/brain/transcript.jsonl"));
    assert_eq!(hook(root.path(), other_surface), json!({}));
    assert_eq!(
        agent_session::current(&root.path().join("polakapi.db"), "agy-terminal").as_deref(),
        Some("second")
    );
    std::fs::write(root.path().join("context-mode.json"), "{}").unwrap();
    let mut tool = event(root.path(), "PreToolUse", "second");
    tool["toolCall"] = json!({"name":"run_command", "args":{"CommandLine":"git log --oneline"}});
    assert_eq!(hook(root.path(), tool), json!({"decision":"allow"}));
}

#[cfg(unix)]
#[test]
fn native_command_rewrite_stores_output_in_the_active_conversations_project_store() {
    let root = tempfile::tempdir().unwrap();
    config(root.path());
    hook(
        root.path(),
        event(root.path(), "SessionStart", "active-conversation"),
    );
    let source = root.path().join("large-source.txt");
    let content = (0..500)
        .map(|line| format!("source_line_{line} = true;\n"))
        .collect::<String>();
    std::fs::write(&source, &content).unwrap();
    let mut tool = event(root.path(), "PreToolUse", "active-conversation");
    tool["toolCall"] = json!({ "name": "run_command", "args": {
        "CommandLine": format!("cat '{}'", source.display()), "WaitMsBeforeAsync": 5000,
    } });
    let reply = hook(root.path(), tool);
    assert_eq!(reply["decision"], "allow");
    let rewritten = reply["overwrite"]["CommandLine"].as_str().unwrap();
    let mut command = Command::new("sh");
    environment(&mut command, root.path());
    let output = command.args(["-c", rewritten]).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(text.contains("Indexed"), "{text}");
    assert!(text.len() < content.len());
    assert!(root.path().join(".polakapi/ctx").is_dir());
    let mut command = Command::new(env!("CARGO_BIN_EXE_polakapi"));
    environment(&mut command, root.path());
    let sources = command
        .args(["ctx", "search", "source_line_250"])
        .output()
        .unwrap();
    assert!(sources.status.success());
    assert!(
        String::from_utf8_lossy(&sources.stdout).contains("source_line_250 = true"),
        "{}",
        String::from_utf8_lossy(&sources.stdout)
    );
    hook(
        root.path(),
        event(root.path(), "SessionStart", "another-conversation"),
    );
    let mut command = Command::new(env!("CARGO_BIN_EXE_polakapi"));
    environment(&mut command, root.path());
    let other = command
        .args(["ctx", "search", "source_line_250"])
        .output()
        .unwrap();
    assert!(other.status.success());
    assert!(!String::from_utf8_lossy(&other.stdout).contains("source_line_250 = true"));
}
