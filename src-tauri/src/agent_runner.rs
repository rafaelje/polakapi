//! Subprocess wrapper for the LLM CLIs invoked in one-shot mode (claude,
//! codex, opencode, cursor). Normalizes the per-CLI output formats into a
//! common [`AgentResult`] and exposes [`run_one_shot`] for features that need
//! a single read-only answer from a CLI.

use std::time::Duration;

use serde::{Deserialize, Serialize};

mod clis;
pub mod parsers;
mod process;

use clis::{invoke_claude, invoke_codex, invoke_cursor, invoke_opencode};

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
        "opencode" => {
            invoke_opencode(model, cwd, None, user_input, None, None, timeout_dur).await
        }
        "cursor" => invoke_cursor(model, cwd, user_input, timeout_dur).await,
        other => Err(format!("unsupported CLI: {other}")),
    }
}

#[cfg(test)]
mod tests;
