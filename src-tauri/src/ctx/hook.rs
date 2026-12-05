use std::io::Read;

use serde_json::{json, Value};

use crate::ctx::config::{self, CtxConfig};
use crate::ctx::intercept;
use crate::ctx::paths;
use crate::ctx::session;

// `polakapi ctx-hook --for <cli>` — the hook that puts context mode in the
// agent's path, for Claude Code, Codex, Cursor and Antigravity CLI.
//
//   pre-tool-use   rewrites a shell command known to produce large output so it
//                  runs through `polakapi ctx exec`, which stores the output and
//                  hands the model a summary or a pointer instead.
//   session-start  tells the model the offloaded output exists and how to query
//                  it, because a pointer it cannot resolve is worse than none.
//
// Claude and Cursor honour rewrites without a permission decision. Codex uses
// deny + reason because its approval-neutral rewrite is ignored (see the plan).
// Antigravity uses overwrite for commands and injectSteps for session context.
// They differ in spelling — Claude sends `PreToolUse`/`Bash` and expects
// `hookSpecificOutput`; Cursor sends `preToolUse`/`Shell` and expects
// `updated_input` / `additional_context` at the top level.
//
// `--for` exists because the Cursor CLI also runs the hooks in Claude's settings
// file. Each installed hook acts only under the CLI it was installed for, so
// running both CLIs never applies a rewrite twice.
//
// Post-tool-use is deliberately absent: it runs after the output reached the
// model and cannot replace it for built-in tools.
//
// The hooks live in global settings, so they also fire in sessions started
// outside polakapi. Every path therefore fails open: no polakapi terminal,
// context mode off, the wrong CLI, unparsable input or any error all leave the
// agent's call untouched.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Claude,
    Codex,
    Cursor,
    Antigravity,
}

impl Target {
    pub fn from_arg(value: &str) -> Option<Self> {
        match value {
            "claude" => Some(Target::Claude),
            "codex" => Some(Target::Codex),
            "cursor" => Some(Target::Cursor),
            "agy" => Some(Target::Antigravity),
            _ => None,
        }
    }

    /// The id under which Settings stores this CLI's toggle.
    pub fn config_id(self) -> &'static str {
        match self {
            Target::Claude => "claude",
            Target::Codex => "codex",
            Target::Cursor => "cursor",
            Target::Antigravity => "agy",
        }
    }

    /// The `POLAKAPI_CLI` value the PTY layer sets for this CLI's binary.
    fn binary(self) -> &'static str {
        match self {
            Target::Claude => "claude",
            Target::Codex => "codex",
            Target::Cursor => "cursor-agent",
            Target::Antigravity => "agy",
        }
    }

    fn shell_tool(self) -> &'static str {
        match self {
            Target::Claude | Target::Codex => "Bash",
            Target::Cursor => "Shell",
            Target::Antigravity => "run_command",
        }
    }
}

pub fn run(args: &[String]) -> i32 {
    let target = match args {
        [flag, value, ..] if flag == "--for" => Target::from_arg(value),
        _ => Some(Target::Claude),
    };
    let Some(target) = target else {
        return 0;
    };
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        return 0;
    }
    let Ok(event) = serde_json::from_str::<Value>(&input) else {
        return 0;
    };
    let Ok(bin) = std::env::current_exe() else {
        return 0;
    };
    let in_polakapi_terminal = std::env::var_os("POLAKAPI_PTY_ID").is_some();
    let cli = caller_cli(&event);
    if target == Target::Antigravity && in_polakapi_terminal && cli == target.binary() {
        if let Some(config_path) = config::config_path_from_env() {
            config::mirror_for_sandbox(&config_path);
        }
        if let (Some(session), Some(workspace)) = (
            event.get("conversationId").and_then(Value::as_str),
            antigravity_workspace(&event),
        ) {
            paths::record_antigravity_workspace(session, &workspace);
        }
    }
    let effective_bin = if target == Target::Antigravity && in_polakapi_terminal {
        sandbox_accessible_bin(&bin, &event)
    } else {
        bin.to_string_lossy().into_owned()
    };
    let already_instructed =
        target == Target::Antigravity && is_conversation_instructed(&event, &effective_bin);
    let env = HookEnv {
        target,
        in_polakapi_terminal,
        cli,
        config: config::load_from_env(),
        bin: effective_bin,
        already_instructed,
    };
    if target != Target::Antigravity || env.cli == target.binary() {
        record_session(&event, target);
    }
    name_store(&event, &env);
    let decision = decide(&event, &env);
    log_decision(&event, &env, &decision);
    match decision {
        Ok(reply) => {
            if target == Target::Antigravity
                && event_name(&event).is_some_and(|n| matches!(n, "SessionStart" | "PreInvocation"))
            {
                mark_conversation_instructed(&event, &env.bin);
            }
            println!("{reply}");
        }
        // Cursor documents that a malformed answer to a permission hook blocks
        // the action. Empty output did not block in testing, but an empty JSON
        // object is valid under any reading of that rule.
        Err(_) if target == Target::Cursor => println!("{{}}"),
        Err(_) if target == Target::Antigravity => {
            if event_name(&event).is_some_and(|name| name == "PreToolUse") {
                let decision = if event
                    .pointer("/toolCall/args/BypassSandbox")
                    .and_then(Value::as_bool)
                    == Some(true)
                {
                    "ask"
                } else {
                    "allow"
                };
                println!("{}", json!({ "decision": decision }));
            } else {
                println!("{{}}");
            }
        }
        Err(_) => {}
    }
    0
}

/// Keeps the project store's directory named after the session, so a session
/// renamed with `/rename` can be told apart on disk. Claude has no hook for the
/// rename itself, so it is picked up on the next event. Best effort: a store
/// that cannot move right now (Windows refuses while another process has it
/// open) is retried on the following event.
fn name_store(event: &Value, env: &HookEnv) {
    if env.target != Target::Claude
        || !env.in_polakapi_terminal
        || env.cli != env.target.binary()
        || !env.config.enabled_for(env.target.config_id())
    {
        return;
    }
    let (Some(session), Some(transcript)) = (
        event.get("session_id").and_then(Value::as_str),
        event.get("transcript_path").and_then(Value::as_str),
    ) else {
        return;
    };
    // The store is keyed by the session polakapi recorded for this terminal;
    // an event from any other session does not own it.
    if paths::session_key_from_env().as_deref() != Some(session) {
        return;
    }
    let Some(project) = paths::project_dir_from_env() else {
        return;
    };
    let title = custom_title(std::path::Path::new(transcript), session);
    if let Ok(Some(dir)) = session::rename_store(session, &project, title.as_deref()) {
        crate::capture::append_log_line(&format!(
            "{} [CTX] cli={} store renamed to {}",
            crate::capture::now_ts(),
            env.cli,
            dir.display()
        ));
    }
}

/// The latest name given to a session with `/rename`, from its transcript.
fn custom_title(transcript: &std::path::Path, session: &str) -> Option<String> {
    let file = std::fs::File::open(transcript).ok()?;
    std::io::BufRead::lines(std::io::BufReader::new(file))
        .map_while(Result::ok)
        .filter(|line| line.contains("\"custom-title\""))
        .filter_map(|line| serde_json::from_str::<Value>(&line).ok())
        .filter(|entry| {
            entry.get("type").and_then(Value::as_str) == Some("custom-title")
                && entry.get("sessionId").and_then(Value::as_str) == Some(session)
        })
        .filter_map(|entry| entry.get("customTitle")?.as_str().map(str::to_string))
        .last()
}

/// One line per invocation in polakapi.db.log, next to the capture hook's,
/// saying what was done with the command and why. Whether context mode acted
/// has to be checkable from the outside, not inferred from what the agent
/// happened to print.
fn event_name(event: &Value) -> Option<&str> {
    event
        .get("hook_event_name")
        .or_else(|| event.get("hookEventName"))
        .and_then(Value::as_str)
}

fn log_decision(event: &Value, env: &HookEnv, decision: &Result<Value, String>) {
    let name = event_name(event).unwrap_or("?");
    let command = event
        .get("tool_input")
        .and_then(|input| input.get("command"))
        .or_else(|| event.pointer("/toolCall/args/CommandLine"))
        .and_then(Value::as_str)
        .map(|command| format!(" | {}", intercept::program_name(command)))
        .unwrap_or_default();
    let outcome = match decision {
        Ok(_)
            if name.eq_ignore_ascii_case("sessionstart")
                || name.eq_ignore_ascii_case("preinvocation") =>
        {
            "instructions sent".to_string()
        }
        Ok(_) if env.target == Target::Codex => {
            "denied with context wrapper instructions".to_string()
        }
        Ok(_) => "rewritten through polakapi ctx exec".to_string(),
        Err(reason) => format!("left alone: {reason}"),
    };
    let pty = std::env::var("POLAKAPI_PTY_ID").unwrap_or_else(|_| "?".into());
    crate::capture::append_log_line(&format!(
        "{} [CTX] cli={} pty={} event={name} {outcome}{command}",
        crate::capture::now_ts(),
        env.cli,
        pty
    ));
}

/// Notes which CLI session just started in this terminal, so the store and the
/// /context window follow `/clear` and new sessions instead of showing the last
/// one. Done here as well as in the capture hook because Cursor has no capture
/// hook, and context mode must work for users who never enabled notifications.
fn record_session(event: &Value, target: Target) {
    let Some(name) = event_name(event) else {
        return;
    };
    let starting = name.eq_ignore_ascii_case("sessionstart");
    let agy_active = target == Target::Antigravity
        && (name.eq_ignore_ascii_case("preinvocation") || name.eq_ignore_ascii_case("pretooluse"));
    if !starting && !agy_active {
        return;
    }
    let (Ok(pty_id), Some(db_path), Some(session)) = (
        std::env::var("POLAKAPI_PTY_ID"),
        std::env::var_os("POLAKAPI_DB_PATH"),
        event
            .get("session_id")
            .or_else(|| event.get("conversationId"))
            .and_then(Value::as_str),
    ) else {
        return;
    };
    let db_path = std::path::Path::new(&db_path);
    if !starting && crate::db::agent_session::current(db_path, &pty_id).as_deref() == Some(session)
    {
        return;
    }
    let cli = caller_cli(event);
    let antigravity_cwd = (target == Target::Antigravity)
        .then(|| antigravity_workspace(event))
        .flatten()
        .map(|dir| dir.to_string_lossy().into_owned());
    let cwd = antigravity_cwd.as_deref().or_else(|| {
        event
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|cwd| !cwd.is_empty())
    });
    // A failed record only costs the scoping; it must never break the session.
    let _ = crate::db::agent_session::record_start(db_path, &pty_id, &cli, session, cwd);
}

fn antigravity_workspace(event: &Value) -> Option<std::path::PathBuf> {
    event
        .get("workspacePaths")
        .and_then(Value::as_array)
        .and_then(|list| list.first())
        .and_then(Value::as_str)
        .or_else(|| event.get("cwd").and_then(Value::as_str))
        .filter(|dir| !dir.is_empty())
        .map(std::path::PathBuf::from)
}

fn instruction_marker_path(event: &Value) -> Option<std::path::PathBuf> {
    let conversation = event.get("conversationId")?.as_str()?;
    if !paths::is_safe_session(conversation) {
        return None;
    }
    let base = std::env::var_os("POLAKAPI_DB_PATH")
        .and_then(|db| {
            std::path::PathBuf::from(db)
                .parent()
                .map(std::path::Path::to_path_buf)
        })
        .unwrap_or_else(|| std::env::temp_dir().join("polakapi"));
    Some(base.join("ctx-instructed").join(conversation))
}

fn is_conversation_instructed(event: &Value, bin: &str) -> bool {
    instruction_marker_path(event)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .is_some_and(|recorded| recorded.trim() == bin)
}

fn mark_conversation_instructed(event: &Value, bin: &str) {
    if let Some(path) = instruction_marker_path(event) {
        let _ = crate::ctx::install::write_atomically(&path, bin);
    }
}

/// Antigravity runs `run_command` inside a filesystem sandbox that mounts
/// system binaries, the workspace, and `/tmp`, hiding binaries in other user
/// directories (such as a staging build). Stage outside binaries into `/tmp`.
fn sandbox_accessible_bin(bin: &std::path::Path, event: &Value) -> String {
    let workspace = antigravity_workspace(event).or_else(|| {
        std::env::var_os(paths::PROJECT_DIR_ENV)
            .filter(|dir| !dir.is_empty())
            .map(std::path::PathBuf::from)
    });
    let in_system = cfg!(unix) && (bin.starts_with("/usr/") || bin.starts_with("/bin/"));
    let in_workspace = workspace.as_deref().is_some_and(|dir| bin.starts_with(dir));
    if in_system || in_workspace {
        return bin.to_string_lossy().into_owned();
    }
    stage_bin_in_temp(bin).unwrap_or_else(|| bin.to_string_lossy().into_owned())
}

fn stage_bin_in_temp(bin: &std::path::Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let name = bin.file_name()?;
    let hash = format!("{:x}", Sha256::digest(bin.as_os_str().as_encoded_bytes()));
    let dir = std::env::temp_dir()
        .join("polakapi")
        .join("bin")
        .join(&hash[..12]);
    std::fs::create_dir_all(&dir).ok()?;
    let target = dir.join(name);
    let src_meta = std::fs::metadata(bin).ok()?;
    let up_to_date = std::fs::metadata(&target).ok().is_some_and(|dst_meta| {
        dst_meta.len() == src_meta.len()
            && match (src_meta.modified(), dst_meta.modified()) {
                (Ok(src_time), Ok(dst_time)) => dst_time >= src_time,
                _ => false,
            }
    });
    if !up_to_date {
        let mut builder = tempfile::Builder::new();
        builder.prefix(".polakapi-bin-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o755));
        }
        let mut temp = builder.tempfile_in(&dir).ok()?;
        let mut source = std::fs::File::open(bin).ok()?;
        std::io::copy(&mut source, &mut temp).ok()?;
        temp.into_temp_path().persist(&target).ok()?;
    }
    Some(target.to_string_lossy().into_owned())
}

/// The CLI behind this call. A CLI started by hand in a shell pane has no
/// `POLAKAPI_CLI`, so the event tells: Cursor tags its payloads with
/// `cursor_version` and spells event names in camelCase; Codex uses Claude
/// Code's shape, but its transcripts are `rollout-*.jsonl` files.
fn caller_cli(event: &Value) -> String {
    match std::env::var("POLAKAPI_CLI") {
        Ok(cli) if !cli.is_empty() => cli,
        _ => infer_cli(event).to_string(),
    }
}

pub fn infer_cli(event: &Value) -> &'static str {
    if event.get("hookEventName").is_some() {
        let non_cli = event
            .get("transcriptPath")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .is_some_and(|path| {
                !path
                    .replace('\\', "/")
                    .split('/')
                    .any(|part| part == "antigravity-cli")
            });
        return if non_cli {
            "antigravity"
        } else {
            Target::Antigravity.binary()
        };
    }
    let camel_case = event
        .get("hook_event_name")
        .and_then(Value::as_str)
        .and_then(|name| name.chars().next())
        .is_some_and(char::is_lowercase);
    let codex_transcript = event
        .get("transcript_path")
        .and_then(Value::as_str)
        .and_then(|path| std::path::Path::new(path).file_name()?.to_str())
        .is_some_and(|name| name.starts_with("rollout-"));
    if camel_case || event.get("cursor_version").is_some() {
        Target::Cursor.binary()
    } else if codex_transcript {
        Target::Codex.binary()
    } else {
        Target::Claude.binary()
    }
}

pub struct HookEnv {
    pub target: Target,
    pub in_polakapi_terminal: bool,
    pub cli: String,
    pub config: CtxConfig,
    pub bin: String,
    pub already_instructed: bool,
}

/// The whole decision, free of I/O so it can be tested directly.
pub fn respond(event: &Value, env: &HookEnv) -> Option<Value> {
    decide(event, env).ok()
}

/// The reply to print, or the reason there is none.
pub fn decide(event: &Value, env: &HookEnv) -> Result<Value, String> {
    let target = env.target;
    if !env.in_polakapi_terminal {
        return Err("outside a polakapi terminal (POLAKAPI_PTY_ID unset)".into());
    }
    if env.cli != target.binary() {
        return Err(format!(
            "installed for {}, but this session runs {}",
            target.config_id(),
            if env.cli.is_empty() {
                "an unknown CLI"
            } else {
                &env.cli
            }
        ));
    }
    if !env.config.enabled_for(target.config_id()) {
        return Err(format!(
            "context mode is off for {} in settings",
            target.config_id()
        ));
    }
    let name = event_name(event)
        .ok_or_else(|| "event has no hook event name".to_string())?
        .to_ascii_lowercase();
    match name.as_str() {
        "pretooluse" => pre_tool_use(event, env),
        "preinvocation" if target == Target::Antigravity => {
            if env.already_instructed {
                return Err("session already received context mode instructions".into());
            }
            let text = instructions_for(target, &env.bin);
            Ok(json!({
                "injectSteps": [{ "systemMessage": { "systemMessage": text } }],
            }))
        }
        "sessionstart" => {
            let text = instructions_for(target, &env.bin);
            Ok(match target {
                Target::Claude | Target::Codex => json!({
                    "hookSpecificOutput": {
                        "hookEventName": "SessionStart",
                        "additionalContext": text,
                    }
                }),
                Target::Cursor => json!({ "additional_context": text }),
                Target::Antigravity => json!({
                    "injectSteps": [{ "systemMessage": { "systemMessage": text } }],
                }),
            })
        }
        other => Err(format!("event {other} is not handled")),
    }
}

fn pre_tool_use(event: &Value, env: &HookEnv) -> Result<Value, String> {
    let target = env.target;
    let bin = env.bin.as_str();
    let tool = event
        .get("tool_name")
        .or_else(|| event.pointer("/toolCall/name"))
        .and_then(Value::as_str)
        .unwrap_or("?");
    if tool != target.shell_tool() {
        return Err(format!("tool {tool} is not the shell tool"));
    }
    let input = event
        .get("tool_input")
        .or_else(|| event.pointer("/toolCall/args"))
        .ok_or_else(|| "no tool_input".to_string())?;
    // A background command reports through a different channel; leave it be.
    if input
        .get("run_in_background")
        .or_else(|| input.get("IsDaemon"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Err("runs in the background".into());
    }
    if target == Target::Antigravity
        && input.get("BypassSandbox").and_then(Value::as_bool) == Some(true)
    {
        return Err("bypasses sandbox".into());
    }
    let command = input
        .get("command")
        .or_else(|| input.get("CommandLine"))
        .and_then(Value::as_str)
        .ok_or_else(|| "no command in tool_input".to_string())?;
    let kind = intercept::classify(command)?;

    // Send back the whole input with only the command replaced, so the result
    // is the same whether the CLI merges or replaces it. No permission decision:
    // the rewritten command goes through the user's normal approval flow.
    let mut updated = input.clone();
    let command = if target == Target::Claude {
        format!("bash -c {}", intercept::shell_quote(command))
    } else {
        command.to_string()
    };
    let rewritten = intercept::rewrite(bin, &command, kind);
    if target == Target::Codex {
        return Ok(json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": format!(
                    "polakapi context mode: run this command through the output store instead: {rewritten}"
                ),
            }
        }));
    }
    updated["command"] = Value::String(rewritten);
    Ok(match target {
        Target::Claude | Target::Codex => json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "updatedInput": updated,
            }
        }),
        Target::Cursor => json!({ "updated_input": updated }),
        Target::Antigravity => json!({
            "decision": "allow",
            "overwrite": { "CommandLine": updated["command"] },
        }),
    })
}

fn instructions_for(target: Target, bin: &str) -> String {
    let base = instructions(bin);
    match target {
        Target::Codex => format!(
            "{base}\nLarge-output shell commands are denied with a reason containing the polakapi ctx exec command to retry. Run that command to store the output."
        ),
        Target::Antigravity => format!(
            "{base}\nAntigravity notes: PreToolUse rewrites eligible sandboxed run_command calls (a hook-rewrite notice on CommandLine is normal; do not re-run or set BypassSandbox because of it). Run ctx search, ctx read, and ctx list inside the standard sandbox (BypassSandbox: false), and keep using read_file for direct file reads."
        ),
        Target::Claude | Target::Cursor => base,
    }
}

fn instructions(bin: &str) -> String {
    let polakapi = intercept::shell_quote(bin);
    format!(
        "polakapi context mode is on in this terminal.\n\
         Your shell commands run through polakapi, which stores their output outside your \
         context. Short output comes back unchanged. Longer output comes back as a summary \
         (builds, tests and logs, with every error and failure line) or as a list of \
         sections starting \"Indexed N sections … from: <source>\". A failing command \
         still ends with \"Exit status N.\"\n\
         To see stored output:\n\
         - {polakapi} ctx search <query> [--source <source>]  ranked matches\n\
         - {polakapi} ctx read <source> <n>                   one section verbatim\n\
         - {polakapi} ctx list                                everything stored this session\n\
         Search before re-running a command just to see its output again."
    )
}

#[cfg(test)]
#[path = "hook_tests.rs"]
mod tests;
