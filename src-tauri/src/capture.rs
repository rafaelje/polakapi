//! `polakapi-capture` helper subcommand.
//!
//! Invoked by Claude / Codex hooks (which inherit the PTY env). Reads one
//! JSON event from stdin and queues the matching agent notification event
//! in `polakapi.db`. Opens its own connection — it does not talk to the
//! running Tauri backend.
//!
//! Two input schemas are accepted:
//! - Internal `CaptureEvent` JSON tagged by `kind` (used by tests and by
//!   hand-rolled integrators).
//! - Native Claude / Codex hook JSON tagged by `hook_event_name` (what
//!   Claude Code and Codex pass on stdin to every hook command). The
//!   helper translates the native shape into a `CaptureEvent` using env
//!   vars `POLAKAPI_PTY_ID` and `POLAKAPI_CLI` injected by `pty_spawn`.
//!
//! Required env vars:
//!   - `POLAKAPI_DB_PATH`: absolute path to `polakapi.db`.
//!
//! Fails soft: any error is logged to stderr and the process exits 0 so
//! the parent CLI hook never blocks on us.
//!
//! Diagnostics: every invocation appends one line to
//! `<POLAKAPI_DB_PATH>.log` (i.e. `polakapi.db.log` next to the DB) with
//! timestamp, CLI, event kind, pty_id, and a short payload preview. Tail
//! it during testing to confirm each CLI's hooks are firing:
//!   `tail -f ~/Library/Application\ Support/com.rafaelje.polakapi/polakapi.db.log`

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::PathBuf;

use crate::db::CaptureEvent;

const LOG_ENV: &str = "POLAKAPI_LOG_PATH";
const MAX_LOG_BYTES: u64 = 1024 * 1024;

/// Entry point for `polakapi capture` — always returns 0 (best-effort,
/// never break the hook chain).
pub fn run() -> i32 {
    let started = std::time::SystemTime::now();
    match try_run() {
        Ok(event) => {
            if let Some(event) = event {
                log_line(&LogPayload::ok(&event, started));
            }
            0
        }
        Err(msg) => {
            eprintln!("polakapi-capture: {msg}");
            log_line(&LogPayload::err(&msg, started));
            0
        }
    }
}

fn try_run() -> Result<Option<CaptureEvent>, String> {
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("read stdin: {e}"))?;
    if buf.trim().is_empty() {
        return Err("empty stdin".into());
    }
    let v: serde_json::Value =
        serde_json::from_str(&buf).map_err(|e| format!("parse json: {e}"))?;
    let is_antigravity = v.get("hookEventName").is_some();
    if is_antigravity {
        print_antigravity_reply(&v);
        if crate::notifications::is_non_cli_antigravity_surface(&v)
            || std::env::var_os("POLAKAPI_DB_PATH").is_none()
            || std::env::var_os("POLAKAPI_PTY_ID").is_none()
        {
            return Ok(None);
        }
    }
    let db_path =
        std::env::var("POLAKAPI_DB_PATH").map_err(|_| "POLAKAPI_DB_PATH not set".to_string())?;
    let db_path = std::path::Path::new(&db_path);
    if let Err(error) = crate::notifications::capture_hook(db_path, &v) {
        eprintln!("polakapi notification capture: {error}");
    }
    if is_antigravity && matches!(hook_event_name(&v), Some("PreInvocation")) {
        record_antigravity_session_if_needed(db_path, &v);
    }
    if matches!(
        hook_event_name(&v),
        Some(
            "Notification"
                | "SubagentStart"
                | "SubagentStop"
                | "PostToolUse"
                | "PreInvocation"
                | "PostInvocation"
        )
    ) {
        return Ok(None);
    }
    let event = if v.get("kind").is_some() {
        serde_json::from_value::<CaptureEvent>(v).map_err(|e| format!("capture event: {e}"))?
    } else {
        translate_cli_hook(&v)?
    };
    // Prompts and responses are not stored: the global agent sessions view
    // replaced that. Which session is running in each terminal still is, because
    // the /context window and the context mode store both depend on it.
    if let CaptureEvent::SessionStart {
        pty_id,
        cli,
        cli_session_id: Some(cli_session_id),
        cwd,
    } = &event
    {
        // ctx-hook records the same start, so a locked database only costs a
        // log line here rather than failing a SessionStart that happened.
        if let Err(error) = crate::db::agent_session::record_start(
            db_path,
            pty_id,
            cli,
            cli_session_id,
            cwd.as_deref(),
        ) {
            eprintln!("polakapi-capture: record session: {error}");
        }
    }
    if matches!(event, CaptureEvent::SessionEnd { .. }) {
        let db = crate::db::Db::open(db_path)?;
        crate::db::apply_event(&db, &event)?;
    }
    Ok(Some(event))
}

/// Resolves the log path: `$POLAKAPI_LOG_PATH` if set, otherwise
/// `<POLAKAPI_DB_PATH>.log` (i.e. `polakapi.db.log`). Returns `None` when
/// neither `POLAKAPI_DB_PATH` nor `POLAKAPI_LOG_PATH` is set — in that
/// case logging is silently skipped (we never want to break the hook
/// chain just because the log dir is missing).
fn log_path() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var(LOG_ENV) {
        if !custom.is_empty() {
            return Some(PathBuf::from(custom));
        }
    }
    let db_path = std::env::var("POLAKAPI_DB_PATH").ok()?;
    Some(PathBuf::from(format!("{db_path}.log")))
}

fn log_line(payload: &LogPayload) {
    append_log_line(&payload.format());
}

/// Appends one line to the diagnostics log next to the database. Shared with
/// the context mode hook so every hook polakapi installs reports to one place.
pub(crate) fn append_log_line(line: &str) {
    let Some(path) = log_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    rotate_if_full(&path);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
}

/// Every hook invocation appends a line, so the log is kept to its latest
/// `MAX_LOG_BYTES` plus one previous file instead of growing forever.
fn rotate_if_full(path: &std::path::Path) {
    let full = std::fs::metadata(path).is_ok_and(|meta| meta.len() > MAX_LOG_BYTES);
    if full {
        let mut previous = path.as_os_str().to_owned();
        previous.push(".1");
        let _ = std::fs::rename(path, previous);
    }
}

struct LogPayload {
    ts: String,
    cli: String,
    pty_id: String,
    kind: String,
    detail: String,
    ok: bool,
    elapsed_ms: u128,
}

impl LogPayload {
    fn ok(event: &CaptureEvent, started: std::time::SystemTime) -> Self {
        let elapsed_ms = started.elapsed().map(|d| d.as_millis()).unwrap_or(0);
        let (cli, pty_id, kind, detail) = describe(event);
        Self {
            ts: now_ts(),
            cli,
            pty_id,
            kind,
            detail,
            ok: true,
            elapsed_ms,
        }
    }

    fn err(msg: &str, started: std::time::SystemTime) -> Self {
        let elapsed_ms = started.elapsed().map(|d| d.as_millis()).unwrap_or(0);
        let cli = std::env::var("POLAKAPI_CLI").unwrap_or_else(|_| "?".into());
        let pty_id = std::env::var("POLAKAPI_PTY_ID").unwrap_or_else(|_| "?".into());
        Self {
            ts: now_ts(),
            cli,
            pty_id,
            kind: "error".into(),
            detail: msg.to_string(),
            ok: false,
            elapsed_ms,
        }
    }

    fn format(&self) -> String {
        let status = if self.ok { "OK" } else { "ERR" };
        format!(
            "{} [{}] cli={} pty={} event={} elapsed_ms={} {}",
            self.ts, status, self.cli, self.pty_id, self.kind, self.elapsed_ms, self.detail
        )
    }
}

fn describe(event: &CaptureEvent) -> (String, String, String, String) {
    match event {
        CaptureEvent::SessionStart {
            pty_id,
            cli,
            cli_session_id,
            cwd,
        } => {
            let detail = format!(
                "session_id={} cwd={}",
                cli_session_id.as_deref().unwrap_or(""),
                cwd.as_deref().unwrap_or("")
            );
            let env = env_cli();
            let cli = if env.is_empty() { cli.clone() } else { env };
            (cli, pty_id.clone(), "session-start".into(), detail)
        }
        CaptureEvent::UserPrompt { pty_id, user_input } => {
            let preview: String = user_input.chars().take(60).collect();
            (env_cli(), pty_id.clone(), "user-prompt".into(), preview)
        }
        CaptureEvent::AssistantStop {
            pty_id,
            response_text,
            ..
        } => {
            // Logged but not persisted — see `try_run` policy note.
            let len = response_text.as_deref().map(|s| s.len()).unwrap_or(0);
            (
                env_cli(),
                pty_id.clone(),
                "stop (dropped, not stored)".into(),
                format!("resp_len={len}"),
            )
        }
        CaptureEvent::SessionEnd { pty_id } => (
            env_cli(),
            pty_id.clone(),
            "session-end".into(),
            String::new(),
        ),
    }
}

/// `POLAKAPI_CLI` is the source of truth for which CLI fired the hook —
/// the env var is injected by `pty_spawn` and inherited by every hook
/// the CLI spawns, whereas the event payload only carries the field on
/// `SessionStart`.
fn env_cli() -> String {
    std::env::var("POLAKAPI_CLI").unwrap_or_default()
}

pub(crate) fn now_ts() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (y, mon, da, h, mi, ss) = chrono_like(secs);
    format!("{y:04}-{mon:02}-{da:02} {h:02}:{mi:02}:{ss:02}")
}

/// Minimal UTC date breakdown without pulling chrono — the helper binary
/// stays small and we avoid adding another dependency just for log lines.
fn chrono_like(secs: u64) -> (u64, u64, u64, u64, u64, u64) {
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let h = rem / 3600;
    let mi = (rem % 3600) / 60;
    let ss = rem % 60;
    // Civil-from-days (Howard Hinnant's algorithm). Returns (y, m, d)
    // proleptic Gregorian. Good enough for log timestamps; we don't care
    // about leap seconds or pre-1970 dates.
    let z = days as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let da = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let mon = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let y = if mon <= 2 { y + 1 } else { y };
    (y as u64, mon, da, h, mi, ss)
}

/// Translates a native Claude / Codex hook JSON into a `CaptureEvent`.
/// Fields referenced come straight from each CLI's hook docs:
/// - `hook_event_name`: one of `SessionStart`, `UserPromptSubmit`, `Stop`,
///   `SessionEnd` (both CLIs use the same event names).
/// - `prompt`: present in `UserPromptSubmit` (both CLIs).
/// - `last_assistant_message`: present in `Stop` (both CLIs; may be null
///   in Codex).
/// - `session_id`: the CLI's own session id (we keep it as
///   `cli_session_id`).
/// - `cwd`: working directory.
/// - `reason`: present in `SessionEnd`.
///
/// `POLAKAPI_PTY_ID` is the bridge attribute to the polakapi terminal
/// tab. `POLAKAPI_CLI` disambiguates `claude` | `codex` | `opencode`.
fn hook_event_name(v: &serde_json::Value) -> Option<&str> {
    v.get("hook_event_name")
        .or_else(|| v.get("hookEventName"))
        .and_then(serde_json::Value::as_str)
}

fn print_antigravity_reply(v: &serde_json::Value) {
    if matches!(hook_event_name(v), Some("Stop" | "PreToolUse")) {
        println!(r#"{{"decision":"allow"}}"#);
    } else {
        println!("{{}}");
    }
}

fn record_antigravity_session_if_needed(db_path: &std::path::Path, v: &serde_json::Value) {
    let (Ok(pty_id), Some(session)) = (
        std::env::var("POLAKAPI_PTY_ID"),
        v.get("conversationId").and_then(serde_json::Value::as_str),
    ) else {
        return;
    };
    if crate::db::agent_session::current(db_path, &pty_id).as_deref() == Some(session) {
        return;
    }
    let cwd = v
        .get("workspacePaths")
        .and_then(serde_json::Value::as_array)
        .and_then(|list| list.first())
        .and_then(serde_json::Value::as_str)
        .or_else(|| v.get("cwd").and_then(serde_json::Value::as_str));
    let _ = crate::db::agent_session::record_start(db_path, &pty_id, "agy", session, cwd);
}

fn translate_cli_hook(v: &serde_json::Value) -> Result<CaptureEvent, String> {
    let pty_id =
        std::env::var("POLAKAPI_PTY_ID").map_err(|_| "POLAKAPI_PTY_ID not set".to_string())?;
    let cli = match std::env::var("POLAKAPI_CLI") {
        Ok(cli) if !cli.is_empty() => cli,
        _ => {
            let inferred = crate::ctx::hook::infer_cli(v);
            if inferred == "antigravity" {
                "agy".to_string()
            } else {
                inferred.to_string()
            }
        }
    };
    let event = hook_event_name(v).ok_or_else(|| "missing hook_event_name".to_string())?;
    let cli_session_id = v
        .get("session_id")
        .or_else(|| v.get("conversationId"))
        .and_then(|s| s.as_str())
        .map(String::from);
    let cwd = v
        .get("workspacePaths")
        .and_then(serde_json::Value::as_array)
        .and_then(|list| list.first())
        .and_then(serde_json::Value::as_str)
        .or_else(|| v.get("cwd").and_then(|s| s.as_str()))
        .map(String::from);
    match event {
        "SessionStart" => Ok(CaptureEvent::SessionStart {
            pty_id,
            cli,
            cli_session_id,
            cwd,
        }),
        "UserPromptSubmit" => {
            let user_input = v
                .get("prompt")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();
            Ok(CaptureEvent::UserPrompt { pty_id, user_input })
        }
        "Stop" => {
            let response_text = v
                .get("last_assistant_message")
                .and_then(|s| s.as_str())
                .map(String::from);
            Ok(CaptureEvent::AssistantStop {
                pty_id,
                response_text,
                tokens_in: None,
                tokens_out: None,
                cost_usd: None,
                elapsed_ms: None,
                error: None,
            })
        }
        "SessionEnd" => Ok(CaptureEvent::SessionEnd { pty_id }),
        other => Err(format!("unsupported hook_event_name: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_log_is_set_aside_and_a_small_one_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("polakapi.db.log");
        std::fs::write(&log, "short\n").unwrap();
        rotate_if_full(&log);
        assert!(log.exists());

        std::fs::write(&log, vec![b'x'; MAX_LOG_BYTES as usize + 1]).unwrap();
        rotate_if_full(&log);
        assert!(!log.exists());
        assert!(dir.path().join("polakapi.db.log.1").exists());
    }
}
