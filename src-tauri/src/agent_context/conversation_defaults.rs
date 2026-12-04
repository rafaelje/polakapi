use super::conversation_settings::Settings;
use crate::{
    agent_sessions::{open_codex_server, read_rpc_response, write_rpc},
    platform_command,
    pty::PtyStore,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{fs::File, io::Read, path::Path, process::Stdio, sync::Arc, time::Duration};
use tauri::State;
use tokio::io::{AsyncBufReadExt, BufReader};

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    id: String,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved: Option<String>,
    efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_effort: Option<String>,
}

#[derive(Default, Serialize)]
pub struct Defaults {
    #[serde(flatten)]
    settings: Settings,
    models: Vec<ModelChoice>,
}

#[tauri::command]
pub async fn agent_conversation_defaults(
    store: State<'_, Arc<PtyStore>>,
    pty_id: String,
) -> Result<Defaults, String> {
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

const CODEX_KEYS: [&str; 6] = [
    "model",
    "model_reasoning_effort",
    "sandbox_mode",
    "default_permissions",
    "approvals_reviewer",
    "model_provider",
];

fn codex_profile_overrides(config: &str) -> Vec<String> {
    config
        .lines()
        .map(str::trim)
        .take_while(|line| !line.starts_with('['))
        .filter_map(|line| {
            let (key, value) = line.split_once('=')?;
            let key = key.trim();
            CODEX_KEYS
                .contains(&key)
                .then(|| format!("{key}={}", value.trim()))
        })
        .collect()
}

fn codex_models(models: &[Value]) -> Vec<ModelChoice> {
    models
        .iter()
        .filter(|model| model["hidden"] != true)
        .filter_map(|model| {
            let id = string(&model["model"]).or_else(|| string(&model["id"]))?;
            Some(ModelChoice {
                label: string(&model["displayName"]).unwrap_or_else(|| id.clone()),
                description: string(&model["description"]),
                resolved: None,
                efforts: model["supportedReasoningEfforts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|effort| string(&effort["reasoningEffort"]))
                    .collect(),
                default_effort: string(&model["defaultReasoningEffort"]),
                id,
            })
        })
        .collect()
}

fn claude_models(models: &[Value]) -> Vec<ModelChoice> {
    models
        .iter()
        .filter_map(|model| {
            let id = string(&model["value"]).filter(|id| id != "default")?;
            let description = string(&model["description"]).unwrap_or_default();
            let mut parts = description.split(" · ").map(str::trim);
            let label = parts
                .next()
                .filter(|label| !label.is_empty())
                .map(str::to_owned)
                .or_else(|| string(&model["displayName"]))
                .unwrap_or_else(|| id.clone());
            let summary = parts.find(|part| !part.starts_with('$') && !part.is_empty());
            Some(ModelChoice {
                id,
                label,
                description: summary.map(str::to_owned),
                resolved: string(&model["resolvedModel"]),
                efforts: if model["supportsEffort"] == true {
                    model["supportedEffortLevels"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(string)
                        .collect()
                } else {
                    vec![]
                },
                default_effort: None,
            })
        })
        .collect()
}

async fn codex(
    mut command: tokio::process::Command,
    cwd: &str,
    args: &[String],
) -> Result<Defaults, String> {
    command.current_dir(cwd);
    if let Some(profile) = flag(args, &["-p", "--profile"]).filter(|name| {
        !name.starts_with('.')
            && name
                .chars()
                .all(|c| c.is_alphanumeric() || "._-".contains(c))
    }) {
        let file = super::conversation_codex::codex_home()
            .and_then(|dir| {
                std::fs::read_to_string(dir.join(format!("{profile}.config.toml"))).ok()
            })
            .unwrap_or_default();
        for value in codex_profile_overrides(&file) {
            command.arg("-c").arg(value);
        }
    }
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
            value
                .split_once('=')
                .is_some_and(|(key, _)| CODEX_KEYS.contains(&key.trim()))
        }) {
            command.arg("-c").arg(value);
        }
    }
    if args.iter().any(|s| s == "--oss") {
        if let Some(provider) = flag(args, &["--local-provider"]) {
            command
                .arg("-c")
                .arg(format!("model_provider={}", json!(provider)));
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
                .or_else(|| {
                    args.iter()
                        .any(|s| s == "--full-auto")
                        .then(|| "workspace-write".to_string())
                })
                .or_else(|| string(&config["default_permissions"]))
                .or_else(|| string(&config["sandbox_mode"]))
        },
    };
    let auto_review = args.iter().any(|s| s == "--approve-for-me")
        || config["approvals_reviewer"] == "auto_review";
    if auto_review
        && !matches!(
            settings.access.as_deref(),
            Some("read-only" | ":read-only" | "danger-full-access" | ":danger-full-access")
        )
    {
        settings.access = Some("auto-review".into());
    }
    if settings.access.is_none() {
        settings.access = Some("cli-default".into());
    }
    write_rpc(
        &mut stdin,
        &json!({"id":3,"method":"model/list","params":{}}),
    )
    .await?;
    let mut models = Vec::new();
    if let Ok(Ok(response)) =
        tokio::time::timeout(Duration::from_secs(4), read_rpc_response(&mut reader, 3)).await
    {
        if let Some(list) = response["result"]["data"].as_array() {
            models = codex_models(list);
            let selected = match settings.model.as_deref() {
                Some(id) => list.iter().find(|m| m["model"] == id || m["id"] == id),
                None => list
                    .iter()
                    .find(|m| m["isDefault"] == true)
                    .or(list.first()),
            };
            if let Some(model) = selected {
                settings.model = settings.model.or_else(|| string(&model["model"]));
                settings.effort = settings
                    .effort
                    .or_else(|| string(&model["defaultReasoningEffort"]));
            }
        }
    }
    Ok(Defaults { settings, models })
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
) -> Result<Defaults, String> {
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
    let mut models = Vec::new();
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
            if method == "initialize" {
                models = claude_models(data["models"].as_array().map_or(&[], Vec::as_slice));
            }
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
    Ok(Defaults { settings, models })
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

    #[test]
    fn forwards_only_top_level_display_keys_from_a_codex_profile() {
        let profile = "model = \"gpt-5-codex\"\nsandbox_mode = 'workspace-write'\napprovals_reviewer = \"auto_review\"\nnotify = []\n[tui]\nmodel = 'ignored'\n";
        assert_eq!(
            codex_profile_overrides(profile),
            [
                "model=\"gpt-5-codex\"",
                "sandbox_mode='workspace-write'",
                "approvals_reviewer=\"auto_review\""
            ]
        );
    }

    #[test]
    fn lists_selectable_models_with_their_effort_levels() {
        let claude = claude_models(&[
            json!({"value":"default","description":"Use the default model"}),
            json!({"value":"sonnet","resolvedModel":"claude-sonnet-5-5","displayName":"Sonnet","description":"Sonnet 5.5 · Efficient for routine tasks · $2/$10 per Mtok","supportsEffort":true,"supportedEffortLevels":["low","high"]}),
            json!({"value":"haiku","displayName":"Haiku","description":"","supportsEffort":false}),
        ]);
        assert_eq!(
            serde_json::to_value(&claude).unwrap(),
            json!([
                {"id":"sonnet","label":"Sonnet 5.5","description":"Efficient for routine tasks","resolved":"claude-sonnet-5-5","efforts":["low","high"]},
                {"id":"haiku","label":"Haiku","efforts":[]}
            ])
        );
        let codex = codex_models(&[
            json!({"model":"gpt-a","displayName":"GPT-A","description":"Fast","hidden":false,"supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}],"defaultReasoningEffort":"low"}),
            json!({"model":"gpt-hidden","hidden":true}),
        ]);
        assert_eq!(
            serde_json::to_value(&codex).unwrap(),
            json!([{"id":"gpt-a","label":"GPT-A","description":"Fast","efforts":["low","high"],"defaultEffort":"low"}])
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
        let codex = codex(cli("codex"), cwd, &[]).await.unwrap().settings;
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
        let claude = claude(cli("claude"), cwd, &args).await.unwrap().settings;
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
