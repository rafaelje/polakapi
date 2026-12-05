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
    let mut unsandboxed = event(root.path(), "PreToolUse", "second");
    unsandboxed["toolCall"] = json!({
        "name": "run_command",
        "args": { "CommandLine": "gh pr create", "BypassSandbox": true }
    });
    assert_eq!(hook(root.path(), unsandboxed), json!({"decision":"ask"}));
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

#[cfg(unix)]
#[test]
fn resumed_conversation_and_sandboxed_commands_work_when_host_paths_are_hidden() {
    let host = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let external_bin_dir = tempfile::tempdir().unwrap();
    let external_bin = external_bin_dir.path().join("polakapi");
    std::fs::copy(env!("CARGO_BIN_EXE_polakapi"), &external_bin).unwrap();
    config(host.path());

    let initial_shell_dir = tempfile::tempdir().unwrap();
    let hidden_config = workspace
        .path()
        .join("unmounted-host-dir/context-mode.json");
    let run_host_hook = |payload: Value| -> Value {
        let mut command = Command::new(&external_bin);
        command
            .env("POLAKAPI_PTY_ID", "agy-sandbox-pane")
            .env("POLAKAPI_DB_PATH", host.path().join("polakapi.db"))
            .env("POLAKAPI_LOG_PATH", host.path().join("polakapi.log"))
            .env("POLAKAPI_CTX_CONFIG", host.path().join("context-mode.json"))
            .env("POLAKAPI_PROJECT_DIR", initial_shell_dir.path())
            .env_remove("POLAKAPI_CLI")
            .current_dir(workspace.path());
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
            .write_all(payload.to_string().as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    };

    let conv = "resumed-conv-1";
    let first_turn = run_host_hook(event(workspace.path(), "PreInvocation", conv));
    let injected = first_turn["injectSteps"][0]["systemMessage"]["systemMessage"]
        .as_str()
        .unwrap();
    assert!(injected.contains("ctx search"));
    assert_eq!(
        agent_session::current(&host.path().join("polakapi.db"), "agy-sandbox-pane").as_deref(),
        Some(conv)
    );
    assert_eq!(
        run_host_hook(event(workspace.path(), "PreInvocation", conv)),
        json!({})
    );

    let mut bypass = event(workspace.path(), "PreToolUse", conv);
    bypass["toolCall"] = json!({
        "name": "run_command",
        "args": { "CommandLine": "git log --oneline", "BypassSandbox": true }
    });
    assert_eq!(run_host_hook(bypass), json!({ "decision": "ask" }));

    let source = workspace.path().join("large-sandbox.txt");
    let content = (0..500)
        .map(|line| format!("sandbox_entry_{line} = 42;\n"))
        .collect::<String>();
    std::fs::write(&source, &content).unwrap();

    let mut tool = event(workspace.path(), "PreToolUse", conv);
    tool["toolCall"] = json!({
        "name": "run_command",
        "args": {
            "CommandLine": format!("cat '{}'", source.display()),
            "WaitMsBeforeAsync": 5000,
            "BypassSandbox": false,
        }
    });
    let reply = run_host_hook(tool);
    assert_eq!(reply["decision"], "allow");
    let rewritten = reply["overwrite"]["CommandLine"].as_str().unwrap();
    assert!(
        !rewritten.contains(&external_bin.display().to_string()),
        "external binary must be staged into temp for sandbox visibility: {rewritten}"
    );

    let metadata = json!({
        "conversationId": "subagent-conv",
        "rootConversationId": conv,
    })
    .to_string();
    // Simulate the sandbox hiding the host config directory after the hook ran.
    let host_config = host.path().join("context-mode.json");
    std::fs::remove_file(&host_config).unwrap();
    let hidden = workspace.path().join("unmounted-host-dir");
    let _ = hidden_config;
    let output = Command::new("sh")
        .args(["-c", rewritten])
        .env("POLAKAPI_PTY_ID", "agy-sandbox-pane")
        .env("POLAKAPI_DB_PATH", hidden.join("polakapi.db"))
        .env("POLAKAPI_CTX_CONFIG", &host_config)
        .env("POLAKAPI_PROJECT_DIR", initial_shell_dir.path())
        .env_remove("POLAKAPI_CLI")
        .env("ANTIGRAVITY_SOURCE_METADATA", &metadata)
        .current_dir(workspace.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("Indexed"), "{stdout}");
    assert!(
        workspace.path().join(".polakapi/ctx").join(conv).is_dir(),
        "sandboxed ctx exec must store under conversationId in agy's workspace, not the shell's initial dir"
    );
    assert!(!initial_shell_dir.path().join(".polakapi").exists());

    let subdir = workspace.path().join("packages/web");
    std::fs::create_dir_all(&subdir).unwrap();
    let staged_bin = rewritten
        .split('\'')
        .nth(1)
        .expect("quoted staged binary path");
    let search = Command::new(staged_bin)
        .args(["ctx", "search", "sandbox_entry_300"])
        .env("POLAKAPI_PTY_ID", "agy-sandbox-pane")
        .env("POLAKAPI_DB_PATH", hidden.join("polakapi.db"))
        .env("POLAKAPI_CTX_CONFIG", &host_config)
        .env("POLAKAPI_PROJECT_DIR", initial_shell_dir.path())
        .env_remove("POLAKAPI_CLI")
        .env("ANTIGRAVITY_SOURCE_METADATA", &metadata)
        .current_dir(&subdir)
        .output()
        .unwrap();
    assert!(search.status.success());
    assert!(
        String::from_utf8_lossy(&search.stdout).contains("sandbox_entry_300 = 42"),
        "{}",
        String::from_utf8_lossy(&search.stdout)
    );
}
