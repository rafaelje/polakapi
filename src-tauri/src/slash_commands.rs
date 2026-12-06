use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::platform_command::user_home_dir;
use crate::pty::PtyStore;

const MAX_COMMANDS: usize = 400;
const MAX_DEPTH: usize = 3;

#[derive(Debug, PartialEq, Serialize)]
pub struct SlashCommand {
    name: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    hint: Option<String>,
    source: String,
}

fn frontmatter(content: &str) -> (HashMap<String, String>, &str) {
    let mut fields = HashMap::new();
    let Some(rest) = content.strip_prefix("---") else {
        return (fields, content);
    };
    let Some(end) = rest.find("\n---") else {
        return (fields, content);
    };
    for line in rest[..end].lines() {
        if let Some((key, value)) = line.split_once(':') {
            let value = value.trim().trim_matches(['"', '\'']).trim();
            if !key.starts_with(' ') && !value.is_empty() {
                fields.insert(key.trim().to_ascii_lowercase(), value.to_string());
            }
        }
    }
    let body = rest[end + 4..].trim_start_matches(['-', '\r', '\n']);
    (fields, body)
}

fn summary(fields: &HashMap<String, String>, body: &str) -> String {
    let text = fields.get("description").cloned().unwrap_or_else(|| {
        body.lines()
            .map(|line| line.trim().trim_start_matches('#').trim())
            .find(|line| !line.is_empty())
            .unwrap_or_default()
            .to_string()
    });
    let mut chars = text.chars();
    let mut short: String = chars.by_ref().take(160).collect();
    if chars.next().is_some() {
        short.push('…');
    }
    short
}

fn markdown_files(root: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut entries: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
    entries.sort();
    for path in entries {
        if path.is_dir() && depth < MAX_DEPTH {
            markdown_files(&path, depth + 1, out);
        } else if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        {
            out.push(path);
        }
    }
}

fn commands(dir: &Path, prefix: &str, source: &str, out: &mut Vec<SlashCommand>) {
    let mut files = Vec::new();
    markdown_files(dir, 0, &mut files);
    for file in files {
        let Some(stem) = file.file_stem().map(|s| s.to_string_lossy().to_string()) else {
            continue;
        };
        let content = fs::read_to_string(&file).unwrap_or_default();
        let (fields, body) = frontmatter(&content);
        out.push(SlashCommand {
            name: format!("{prefix}{stem}"),
            description: summary(&fields, body),
            hint: fields.get("argument-hint").cloned(),
            source: source.to_string(),
        });
    }
}

fn skills(dir: &Path, prefix: &str, source: &str, out: &mut Vec<SlashCommand>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
    entries.sort();
    for path in entries {
        let Ok(content) = fs::read_to_string(path.join("SKILL.md")) else {
            continue;
        };
        let (fields, body) = frontmatter(&content);
        if fields.get("user-invocable").map(String::as_str) == Some("false") {
            continue;
        }
        let Some(name) = fields.get("name").cloned().or_else(|| {
            path.file_name()
                .map(|name| name.to_string_lossy().to_string())
        }) else {
            continue;
        };
        out.push(SlashCommand {
            name: format!("{prefix}{name}"),
            description: summary(&fields, body),
            hint: fields.get("argument-hint").cloned(),
            source: source.to_string(),
        });
    }
}

fn enabled_plugins(home: &Path, cwd: Option<&Path>) -> Vec<(String, PathBuf)> {
    let read = |path: PathBuf| -> Value {
        fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null)
    };
    let claude = home.join(".claude");
    let installed = read(claude.join("plugins").join("installed_plugins.json"));
    let mut settings = vec![read(claude.join("settings.json"))];
    if let Some(cwd) = cwd {
        settings.push(read(cwd.join(".claude").join("settings.json")));
        settings.push(read(cwd.join(".claude").join("settings.local.json")));
    }
    let mut out = Vec::new();
    for (key, installs) in installed["plugins"].as_object().into_iter().flatten() {
        let enabled = settings
            .iter()
            .rev()
            .find_map(|file| file["enabledPlugins"][key].as_bool())
            .unwrap_or(true);
        if !enabled {
            continue;
        }
        let install = installs.as_array().into_iter().flatten().find(|install| {
            install["scope"].as_str() == Some("user")
                || cwd.is_some_and(|cwd| install["projectPath"].as_str() == cwd.to_str())
        });
        if let Some(path) = install.and_then(|install| install["installPath"].as_str()) {
            let name = key.split('@').next().unwrap_or(key).to_string();
            out.push((name, PathBuf::from(path)));
        }
    }
    out.sort();
    out
}

fn list(agent: &str, home: &Path, cwd: Option<&Path>) -> Vec<SlashCommand> {
    if agent == "agy" {
        return Vec::new();
    }
    let mut out = Vec::new();
    if agent == "codex" {
        commands(
            &home.join(".codex").join("prompts"),
            "prompts:",
            "personal",
            &mut out,
        );
    } else {
        if let Some(cwd) = cwd {
            commands(
                &cwd.join(".claude").join("commands"),
                "",
                "project",
                &mut out,
            );
            skills(&cwd.join(".claude").join("skills"), "", "project", &mut out);
        }
        commands(
            &home.join(".claude").join("commands"),
            "",
            "personal",
            &mut out,
        );
        skills(
            &home.join(".claude").join("skills"),
            "",
            "personal",
            &mut out,
        );
        for (plugin, root) in enabled_plugins(home, cwd) {
            let prefix = format!("{plugin}:");
            commands(&root.join("commands"), &prefix, &plugin, &mut out);
            skills(&root.join("skills"), &prefix, &plugin, &mut out);
        }
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|command| seen.insert(command.name.clone()));
    out.truncate(MAX_COMMANDS);
    out
}

#[tauri::command(async)]
pub fn conversation_commands(
    store: State<'_, Arc<PtyStore>>,
    pty_id: String,
    agent: String,
) -> Vec<SlashCommand> {
    let Some(home) = user_home_dir() else {
        return Vec::new();
    };
    let cwd = store
        .session(&pty_id)
        .and_then(|session| session.cwd.clone())
        .map(PathBuf::from);
    list(&agent, &home, cwd.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, content: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    #[test]
    fn lists_project_personal_and_enabled_plugin_commands_for_claude() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let claude = home.path().join(".claude");
        write(
            &project.path().join(".claude/commands/ship.md"),
            "---\ndescription: Ship the branch\nargument-hint: [version]\n---\nDo it",
        );
        write(
            &claude.join("commands/notes/standup.md"),
            "# Write my standup\n\nBody",
        );
        write(
            &claude.join("skills/impeccable/SKILL.md"),
            "---\nname: impeccable\ndescription: Design work\n---\n",
        );
        write(
            &claude.join("skills/hidden/SKILL.md"),
            "---\nname: hidden\nuser-invocable: false\n---\n",
        );
        let plugin = home.path().join("plugins/diagram");
        write(
            &plugin.join("commands/doctor.md"),
            "---\ndescription: Run diagnostics\n---\n",
        );
        let off = home.path().join("plugins/off");
        write(&off.join("commands/nope.md"), "Nope");
        write(
            &claude.join("plugins/installed_plugins.json"),
            &serde_json::json!({ "plugins": {
                "diagram-design@m": [{ "scope": "user", "installPath": plugin }],
                "off@m": [{ "scope": "user", "installPath": off }],
            }})
            .to_string(),
        );
        write(
            &claude.join("settings.json"),
            r#"{"enabledPlugins":{"diagram-design@m":true,"off@m":false}}"#,
        );

        let names: Vec<(String, String, Option<String>)> =
            list("claude", home.path(), Some(project.path()))
                .into_iter()
                .map(|c| (c.name, c.description, c.hint))
                .collect();
        assert_eq!(
            names,
            vec![
                (
                    "ship".into(),
                    "Ship the branch".into(),
                    Some("[version]".into())
                ),
                ("standup".into(), "Write my standup".into(), None),
                ("impeccable".into(), "Design work".into(), None),
                (
                    "diagram-design:doctor".into(),
                    "Run diagnostics".into(),
                    None
                ),
            ]
        );
    }

    #[test]
    fn lists_codex_prompts_under_their_namespace() {
        let home = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".codex/prompts/review.md"),
            "---\ndescription: Review my diff\n---\n",
        );
        let commands = list("codex", home.path(), None);
        assert_eq!(commands[0].name, "prompts:review");
        assert_eq!(commands[0].source, "personal");
    }
}
