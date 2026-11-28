//! Subprocess wrapper for the LLM CLIs invoked in one-shot mode (claude,
//! codex, opencode, cursor). Normalizes the per-CLI output formats into a
//! common [`AgentResult`] and exposes two Tauri commands:
//!
//! - [`run_agent_oneshot`]: full one-shot invocation used by
//!   `/adversarial review` (and any feature that persists prompts under a
//!   run directory).
//! - [`validate_cli_model`]: lightweight CLI-presence check used by the
//!   setup forms.

use std::process::Stdio;
use std::time::Duration;

use crate::platform_command;
use serde::{Deserialize, Serialize};

mod clis;
pub mod parsers;
mod process;
mod scope;

use clis::{invoke_claude, invoke_codex, invoke_cursor, invoke_opencode};
use scope::{is_allowed_run_dir_root, normalize_effort, validate_invocation_scope};

const DEFAULT_TIMEOUT_SECS: u64 = 300;

/// Normalized output of any LLM CLI invoked in one-shot mode.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentResult {
    pub text: String,
    pub tokens_in: Option<u64>,
    pub tokens_out: Option<u64>,
    pub cost_usd: Option<f64>,
    pub session_id: Option<String>,
    pub error: Option<String>,
}

impl AgentResult {
    fn empty_with_error(message: impl Into<String>) -> Self {
        Self {
            text: String::new(),
            tokens_in: None,
            tokens_out: None,
            cost_usd: None,
            session_id: None,
            error: Some(message.into()),
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_agent_oneshot(
    cli: String,
    model: String,
    cwd: String,
    run_id: String,
    system_prompt_path: Option<String>,
    user_input: String,
    timeout_secs: Option<u64>,
    session_id: Option<String>,
    effort: Option<String>,
    run_dir_root: Option<String>,
) -> Result<AgentResult, String> {
    let secs = timeout_secs
        .filter(|s| *s >= 1)
        .unwrap_or(DEFAULT_TIMEOUT_SECS);

    let cli_lower = cli.to_ascii_lowercase();
    let sid = session_id.as_deref();
    let timeout_dur = Duration::from_secs(secs);
    let root = run_dir_root.as_deref().unwrap_or(".adversarial");
    if !is_allowed_run_dir_root(root) {
        return Err(format!("invalid run_dir_root: {root}"));
    }
    let scope = validate_invocation_scope(&cwd, &run_id, root, system_prompt_path.as_deref())?;
    let cwd = platform_command::external_path(&scope.cwd)
        .to_string_lossy()
        .to_string();
    let system_prompt_path = scope.system_prompt_path.as_deref();
    let effort = normalize_effort(effort.as_deref());

    match cli_lower.as_str() {
        "claude" => {
            invoke_claude(
                &model,
                &cwd,
                system_prompt_path,
                &user_input,
                sid,
                effort.as_deref(),
                false,
                timeout_dur,
            )
            .await
        }
        "codex" => {
            invoke_codex(
                &model,
                &cwd,
                system_prompt_path,
                &user_input,
                sid,
                effort.as_deref(),
                false,
                timeout_dur,
            )
            .await
        }
        "opencode" => {
            invoke_opencode(
                &model,
                &cwd,
                system_prompt_path,
                &user_input,
                sid,
                effort.as_deref(),
                timeout_dur,
            )
            .await
        }
        other => Err(format!("unsupported CLI: {other}")),
    }
}

/// One-shot invocation without run-scope validation. Used by features (e.g.
/// `/skills`) that need a single normalized answer from a CLI against an
/// arbitrary working directory. Every CLI here is invoked read-only.
pub async fn run_one_shot(
    cli: &str,
    model: &str,
    cwd: &str,
    user_input: &str,
    timeout_dur: Duration,
) -> Result<AgentResult, String> {
    match cli.to_ascii_lowercase().as_str() {
        "claude" => {
            invoke_claude(model, cwd, None, user_input, None, None, true, timeout_dur).await
        }
        "codex" => invoke_codex(model, cwd, None, user_input, None, None, true, timeout_dur).await,
        "cursor" => invoke_cursor(model, cwd, user_input, timeout_dur).await,
        other => Err(format!("unsupported CLI: {other}")),
    }
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliValidation {
    pub ok: bool,
    pub reason: Option<String>,
}

impl CliValidation {
    fn ok() -> Self {
        Self {
            ok: true,
            reason: None,
        }
    }
    fn err(reason: impl Into<String>) -> Self {
        Self {
            ok: false,
            reason: Some(reason.into()),
        }
    }
}

#[tauri::command]
pub async fn validate_cli_model(cli: String, _model: String) -> Result<CliValidation, String> {
    let cli_lower = cli.to_ascii_lowercase();
    if !matches!(cli_lower.as_str(), "claude" | "codex" | "opencode") {
        return Ok(CliValidation::err(format!("unsupported CLI: {cli}")));
    }

    let mut cmd = match platform_command::tokio_command(&cli_lower) {
        Ok(command) => command,
        Err(_) => return Ok(CliValidation::err(format!("{cli_lower} not found in PATH"))),
    };
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CliValidation::err(format!("{cli_lower} not found in PATH")));
        }
        Err(e) => {
            return Ok(CliValidation::err(format!(
                "error invoking {cli_lower}: {e}"
            )));
        }
    };

    match tokio::time::timeout(Duration::from_secs(10), child.wait_with_output()).await {
        Ok(Ok(out)) if out.status.success() => Ok(CliValidation::ok()),
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let snippet = stderr.lines().next().unwrap_or("").trim();
            Ok(CliValidation::err(format!(
                "{cli_lower} --version exit {}: {snippet}",
                out.status
            )))
        }
        Ok(Err(e)) => Ok(CliValidation::err(format!(
            "error waiting on {cli_lower}: {e}"
        ))),
        Err(_) => Ok(CliValidation::err("validation timeout")),
    }
}

#[cfg(test)]
mod tests;
