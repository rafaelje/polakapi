use std::path::PathBuf;
use std::time::Duration;

use super::parsers::{
    extract_codex_error, parse_claude_json, parse_codex_jsonl, parse_cursor_json,
    parse_opencode_stream,
};
use super::process::run_command;
use super::AgentResult;
use crate::platform_command;

pub(super) async fn invoke_cursor(
    model: &str,
    cwd: &str,
    user_input: &str,
    timeout_dur: Duration,
) -> Result<AgentResult, String> {
    let mut cmd = platform_command::tokio_command("cursor-agent")?;
    cmd.arg("-p")
        .arg(user_input)
        .arg("--mode")
        .arg("ask")
        .arg("--trust")
        .arg("--output-format")
        .arg("json")
        .arg("--model")
        .arg(model);

    let output = run_command(cmd, cwd, "cursor", None, timeout_dur).await?;
    if !output.status.success() {
        return Ok(AgentResult::empty_with_error(format!(
            "cursor exit {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    parse_cursor_json(&String::from_utf8_lossy(&output.stdout))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn invoke_claude(
    model: &str,
    cwd: &str,
    system_prompt_path: Option<&str>,
    user_input: &str,
    session_id: Option<&str>,
    effort: Option<&str>,
    read_only: bool,
    timeout_dur: Duration,
) -> Result<AgentResult, String> {
    if effort.is_some() {
        // Non-fatal: the log line records the requested effort.
    }
    let mut cmd = platform_command::tokio_command("claude")?;
    cmd.arg("-p")
        .arg(user_input)
        .arg("--output-format")
        .arg("json")
        .arg("--model")
        .arg(model);
    if read_only {
        // With Read as the only allowed tool no MCP tool can ever be called,
        // yet a full user config starts about 2 GB of servers per run.
        cmd.arg("--allowedTools")
            .arg("Read")
            .arg("--strict-mcp-config")
            .arg("--mcp-config")
            .arg(r#"{"mcpServers":{}}"#);
    }

    if let Some(sid) = session_id {
        cmd.arg("--resume").arg(sid);
    } else if let Some(path) = system_prompt_path {
        let content = std::fs::read_to_string(path)
            .map_err(|e| format!("could not read system prompt: {e}"))?;
        cmd.arg("--append-system-prompt").arg(content);
    }

    let output = run_command(cmd, cwd, "claude", effort, timeout_dur).await?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    if !stdout.trim().is_empty() {
        let parsed = parse_claude_json(&stdout)?;
        if !parsed.text.is_empty() || parsed.error.is_some() {
            return Ok(parsed);
        }
    }

    if !output.status.success() {
        return Ok(AgentResult::empty_with_error(format!(
            "claude exit {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )));
    }

    parse_claude_json(&stdout)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn invoke_codex(
    model: &str,
    cwd: &str,
    system_prompt_path: Option<&str>,
    user_input: &str,
    session_id: Option<&str>,
    effort: Option<&str>,
    read_only: bool,
    timeout_dur: Duration,
) -> Result<AgentResult, String> {
    let tmp = tempfile::Builder::new()
        .prefix("agent-codex-last-")
        .suffix(".txt")
        .tempfile()
        .map_err(|e| format!("could not create tempfile for codex: {e}"))?;
    let tmp_path: PathBuf = tmp.path().to_path_buf();

    let full_input = if session_id.is_some() {
        user_input.to_string()
    } else {
        let mut s = String::new();
        if let Some(path) = system_prompt_path {
            let content = std::fs::read_to_string(path)
                .map_err(|e| format!("could not read system prompt: {e}"))?;
            s.push_str(&content);
            s.push_str("\n\n---\n\n");
        }
        s.push_str(user_input);
        s
    };

    let mut cmd = platform_command::tokio_command("codex")?;
    if let Some(level) = effort {
        cmd.arg("-c").arg(format!("model_reasoning_effort={level}"));
    }
    if read_only {
        cmd.arg("-c").arg("sandbox_mode=read-only");
    }
    cmd.arg("exec");
    if let Some(sid) = session_id {
        cmd.arg("resume")
            .arg("--model")
            .arg(model)
            .arg("--json")
            .arg("--output-last-message")
            .arg(&tmp_path)
            .arg("--")
            .arg(sid)
            .arg(&full_input);
    } else {
        cmd.arg("--model")
            .arg(model)
            .arg("--json")
            .arg("--output-last-message")
            .arg(&tmp_path)
            .arg("--")
            .arg(&full_input);
    }

    let output = run_command(cmd, cwd, "codex", effort, timeout_dur).await?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();

    if !output.status.success() {
        let detail = extract_codex_error(&stdout).unwrap_or_else(|| {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            if stderr.is_empty() {
                format!("exit {}", output.status)
            } else {
                stderr
            }
        });
        return Ok(AgentResult::empty_with_error(format!("codex: {detail}")));
    }

    let last_message = std::fs::read_to_string(&tmp_path).unwrap_or_default();
    parse_codex_jsonl(&stdout, &last_message)
}

pub(super) async fn invoke_opencode(
    model: &str,
    cwd: &str,
    system_prompt_path: Option<&str>,
    user_input: &str,
    session_id: Option<&str>,
    effort: Option<&str>,
    timeout_dur: Duration,
) -> Result<AgentResult, String> {
    let _ = effort;
    let full_input = if session_id.is_some() {
        user_input.to_string()
    } else {
        let mut s = String::new();
        if let Some(path) = system_prompt_path {
            let content = std::fs::read_to_string(path)
                .map_err(|e| format!("could not read system prompt: {e}"))?;
            s.push_str(&content);
            s.push_str("\n\n---\n\n");
        }
        s.push_str(user_input);
        s
    };

    let mut cmd = platform_command::tokio_command("opencode")?;
    cmd.arg("run")
        .arg("--format")
        .arg("json")
        .arg("--model")
        .arg(model);
    if let Some(sid) = session_id {
        cmd.arg("--session").arg(sid);
    }
    cmd.arg("--");
    cmd.arg(&full_input);

    let output = run_command(cmd, cwd, "opencode", effort, timeout_dur).await?;

    if !output.status.success() {
        return Ok(AgentResult::empty_with_error(format!(
            "opencode exit {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_opencode_stream(&stdout)
}
