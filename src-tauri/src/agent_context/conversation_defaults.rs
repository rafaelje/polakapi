use super::conversation_settings::Settings;
use crate::{
    agent_sessions::{open_codex_server, read_rpc_response, write_rpc},
    platform_command,
    pty::PtyStore,
};
use serde_json::{json, Value};
use std::{fs::File, io::Read, path::Path, process::Stdio, sync::Arc, time::Duration};
use tauri::State;
use tokio::io::{AsyncBufReadExt, BufReader};

#[tauri::command]
pub async fn agent_conversation_defaults(
    store: State<'_, Arc<PtyStore>>,
    pty_id: String,
) -> Result<Settings, String> {
    let session = store.session(&pty_id).ok_or("Terminal closed")?;
    let cwd = session.cwd.as_deref().ok_or("Missing terminal directory")?;
    tokio::time::timeout(Duration::from_secs(12), async {
        let end = session
            .launch_args
            .iter()
            .position(|arg| arg == "--")
            .unwrap_or(session.launch_args.len());
        let args = &session.launch_args[..end];
        match session.cli.as_deref() {
            Some("codex") => codex(platform_command::tokio_command("codex")?, cwd, args).await,
            Some("claude") => claude(platform_command::tokio_command("claude")?, cwd, args).await,
            _ => Err("Unsupported terminal".into()),
        }
    })
    .await
    .map_err(|_| "Session settings timed out".to_string())?
}

fn flag<'a>(args: &'a [String], names: &[&str]) -> Option<&'a str> {
    let mut found = None;
    let mut tokens = args.iter().map(String::as_str);
    while let Some(token) = tokens.next() {
        if token == "--" {
            break;
        }
        let (name, inline) = token
            .split_once('=')
            .map_or((token, None), |(k, v)| (k, Some(v)));
        if names.contains(&name) {
            found = inline.or_else(|| tokens.next());
        }
    }
    found
}

fn string(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

async fn codex(
    mut command: tokio::process::Command,
    cwd: &str,
    args: &[String],
) -> Result<Settings, String> {
    command.current_dir(cwd);
    let mut tokens = args.iter();
    while let Some(token) = tokens.next() {
        if token == "--" {
            break;
        }
        let override_value = if token == "-c" || token == "--config" {
            tokens.next().map(String::as_str)
        } else {
            token.strip_prefix("--config=")
        };
        if let Some(value) = override_value.filter(|value| {
            value.split_once('=').is_some_and(|(key, _)| {
                matches!(
                    key.trim(),
                    "model"
                        | "model_reasoning_effort"
                        | "sandbox_mode"
                        | "default_permissions"
                        | "model_provider"
                )
            })
        }) {
            command.arg("-c").arg(value);
        }
    }
    let (_child, mut stdin, mut reader) = open_codex_server(command).await?;
    write_rpc(
        &mut stdin,
        &json!({"id":2,"method":"config/read","params":{"cwd":cwd,"includeLayers":false}}),
    )
    .await?;
    let response = read_rpc_response(&mut reader, 2).await?;
    let config = &response["result"]["config"];
    let mut settings = Settings {
        model: flag(args, &["-m", "--model"])
            .map(str::to_owned)
            .or_else(|| string(&config["model"])),
        effort: string(&config["model_reasoning_effort"]),
        access: if args
            .iter()
            .any(|s| s == "--dangerously-bypass-approvals-and-sandbox")
        {
            Some("danger-full-access".into())
        } else {
            flag(args, &["-s", "--sandbox"])
                .map(str::to_owned)
                .or_else(|| string(&config["default_permissions"]))
                .or_else(|| string(&config["sandbox_mode"]))
        },
    };
    if settings.access.is_none() {
        settings.access = Some("cli-default".into());
    }
    if settings.model.is_none() || settings.effort.is_none() {
        write_rpc(
            &mut stdin,
            &json!({"id":3,"method":"model/list","params":{}}),
        )
        .await?;
        if let Ok(Ok(response)) =
            tokio::time::timeout(Duration::from_secs(4), read_rpc_response(&mut reader, 3)).await
        {
            if let Some(models) = response["result"]["data"].as_array() {
                let selected = match settings.model.as_deref() {
                    Some(id) => models.iter().find(|m| m["model"] == id || m["id"] == id),
                    None => models
                        .iter()
                        .find(|m| m["isDefault"] == true)
                        .or(models.first()),
                };
                if let Some(model) = selected {
                    settings.model = settings.model.or_else(|| string(&model["model"]));
                    settings.effort = settings
                        .effort
                        .or_else(|| string(&model["defaultReasoningEffort"]));
                }
            }
        }
    }
    Ok(settings)
}

fn claude_overrides(cwd: &str, args: &[String]) -> Option<Value> {
    let value = flag(args, &["--settings"])?;
    let config: Value = if value.trim_start().starts_with('{') {
        serde_json::from_str(value).ok()?
    } else {
        let file = File::open(Path::new(cwd).join(value)).ok()?;
        serde_json::from_reader(file.take(1024 * 1024)).ok()?
    };
    let mut relevant = json!({});
    for name in ["model", "effortLevel", "modelSettings"] {
        if let Some(value) = config.get(name) {
            relevant[name] = value.clone();
        }
    }
    if let Some(mode) = config
        .pointer("/permissions/defaultMode")
        .and_then(Value::as_str)
    {
        relevant["permissions"] = json!({"defaultMode":mode});
    }
    Some(relevant)
}

async fn claude(
    mut cmd: tokio::process::Command,
    cwd: &str,
    args: &[String],
) -> Result<Settings, String> {
    cmd.current_dir(cwd).args([
        "--bare",
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--mcp-config",
        r#"{"mcpServers":{}}"#,
        "--tools",
        "",
    ]);
    if let Some(overrides) = claude_overrides(cwd, args) {
        cmd.arg("--settings").arg(overrides.to_string());
    }
    for name in ["--model", "--effort", "--setting-sources"] {
        if let Some(value) = flag(args, &[name]) {
            cmd.arg(name).arg(value);
        }
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("Missing Claude stdin")?;
    let mut lines = BufReader::new(child.stdout.take().ok_or("Missing Claude stdout")?).lines();
    let mut settings = Settings::default();
    for (id, method) in [("1", "initialize"), ("2", "get_settings")] {
        write_rpc(
            &mut stdin,
            &json!({"type":"control_request","request_id":id,"request":{"subtype":method}}),
        )
        .await?;
        while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
            let Ok(record) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if record["type"] != "control_response" || record["response"]["request_id"] != id {
                continue;
            }
            let data = &record["response"]["response"];
            if method == "get_settings" {
                settings.model = string(&data["applied"]["model"]);
                settings.effort = string(&data["applied"]["effort"]);
                settings.access = flag(args, &["--permission-mode"])
                    .map(str::to_owned)
                    .or_else(|| string(&data["effective"]["permissions"]["defaultMode"]));
                if args.iter().any(|s| s == "--dangerously-skip-permissions") {
                    settings.access = Some("bypassPermissions".into());
                }
                if settings.access.is_none() {
                    settings.access = Some("cli-default".into());
                }
            }
            break;
        }
    }
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_projects_display_settings_from_inline_overrides() {
        let args = vec![r#"--settings={"model":"sonnet","permissions":{"defaultMode":"plan","allow":["any"]},"hooks":{"SessionStart":[]},"apiKeyHelper":"irrelevant"}"#.to_string()];
        assert_eq!(
            claude_overrides(".", &args),
            Some(json!({"model":"sonnet","permissions":{"defaultMode":"plan"}}))
        );
    }

    #[tokio::test]
    #[ignore = "requires the Codex and Claude Code executables on PATH"]
    async fn reads_native_settings_without_starting_a_turn() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let cwd = root.to_str().unwrap();
        let cli = |program: &str| {
            let mut cmd = platform_command::tokio_command(program).unwrap();
            cmd.env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .env("HOME", root)
                .env("CODEX_HOME", root)
                .env("CLAUDE_CONFIG_DIR", root)
                .env("HTTP_PROXY", "http://127.0.0.1:1")
                .env("HTTPS_PROXY", "http://127.0.0.1:1")
                .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:1")
                .env("ANTHROPIC_API_KEY", "fixture")
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
            cmd
        };
        std::fs::write(
            root.join("config.toml"),
            "model = 'gpt-5.4'\nmodel_reasoning_effort = 'low'\nsandbox_mode = 'read-only'\n",
        )
        .unwrap();
        let codex = codex(cli("codex"), cwd, &[]).await.unwrap();
        assert_eq!(codex.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(codex.effort.as_deref(), Some("low"));
        assert_eq!(codex.access.as_deref(), Some("read-only"));
        let args = [
            "--model",
            "sonnet",
            "--effort",
            "high",
            "--permission-mode",
            "plan",
        ]
        .map(str::to_string);
        let claude = claude(cli("claude"), cwd, &args).await.unwrap();
        assert!(claude.model.is_some_and(|s| s.contains("sonnet")));
        assert_eq!(claude.effort.as_deref(), Some("high"));
        assert_eq!(claude.access.as_deref(), Some("plan"));
        assert!(
            !root.join("sessions").exists()
                || !std::fs::read_dir(root.join("sessions"))
                    .unwrap()
                    .any(|entry| entry.unwrap().path().is_dir())
        );
    }
}
