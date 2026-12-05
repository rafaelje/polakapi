use std::path::Path;

use super::{is_marker, read_settings, InstallHooksResult, POLAKAPI_HOOK_MARKER};

pub(super) fn hooks_path(home: &Path) -> std::path::PathBuf {
    home.join(".gemini").join("config").join("hooks.json")
}

pub(super) fn install_at_home(bin: &str, home: &Path) -> Result<InstallHooksResult, String> {
    let path = hooks_path(home);
    if let Some(directory) = path.parent() {
        std::fs::create_dir_all(directory)
            .map_err(|e| format!("mkdir {}: {e}", directory.display()))?;
    }
    let mut root = read_settings(&path)?;
    let already_installed = has_marker(&root);
    merge(&mut root, bin)?;
    let serialized = serde_json::to_string_pretty(&root)
        .map_err(|e| format!("serialize {}: {e}", path.display()))?;
    std::fs::write(&path, serialized).map_err(|e| format!("write {}: {e}", path.display()))?;
    Ok(InstallHooksResult {
        cli: "agy".to_string(),
        ok: true,
        message: format!(
            "{} hooks in {}",
            if already_installed {
                "updated"
            } else {
                "installed"
            },
            path.display()
        ),
        already_installed,
    })
}

fn is_grouped_event(event: &str) -> bool {
    matches!(event, "PreToolUse" | "PostToolUse")
}

pub(super) fn has_marker(root: &serde_json::Value) -> bool {
    root.as_object()
        .into_iter()
        .flat_map(|groups| groups.values())
        .filter_map(serde_json::Value::as_object)
        .flat_map(|events| events.iter())
        .any(|(event, entries)| {
            let Some(list) = entries.as_array() else {
                return false;
            };
            if is_grouped_event(event) {
                list.iter()
                    .filter_map(|group| group.get("hooks"))
                    .filter_map(serde_json::Value::as_array)
                    .flatten()
                    .any(is_marker)
            } else {
                list.iter().any(is_marker)
            }
        })
}

fn merge(root: &mut serde_json::Value, bin: &str) -> Result<(), String> {
    let groups = root
        .as_object_mut()
        .ok_or_else(|| "Antigravity hooks root is not a JSON object".to_string())?;
    groups.retain(|_, group| {
        let Some(events) = group.as_object_mut() else {
            return true;
        };
        let mut removed = false;
        events.retain(|event, entries| {
            let Some(list) = entries.as_array_mut() else {
                return true;
            };
            let mut touched = false;
            list.retain_mut(|entry| {
                if is_grouped_event(event) {
                    if let Some(handlers) = entry
                        .get_mut("hooks")
                        .and_then(serde_json::Value::as_array_mut)
                    {
                        let before = handlers.len();
                        handlers.retain(|handler| !is_marker(handler));
                        let changed = before != handlers.len();
                        touched |= changed;
                        return !changed || !handlers.is_empty();
                    }
                    true
                } else if is_marker(entry) {
                    touched = true;
                    false
                } else {
                    true
                }
            });
            removed |= touched;
            !touched || !list.is_empty()
        });
        !removed || !events.is_empty()
    });

    let events = groups
        .entry(POLAKAPI_HOOK_MARKER)
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or_else(|| {
            format!("Antigravity hook group {POLAKAPI_HOOK_MARKER} is not a JSON object")
        })?;
    let handler = serde_json::json!({
        "type": "command",
        "command": format!("\"{bin}\" capture"),
        "_polakapi": POLAKAPI_HOOK_MARKER
    });
    for (event, entry) in [
        ("SessionStart", handler.clone()),
        ("PreInvocation", handler.clone()),
        (
            "PostToolUse",
            serde_json::json!({ "matcher": "*", "hooks": [handler.clone()] }),
        ),
        ("Stop", handler),
    ] {
        events
            .entry(event)
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .ok_or_else(|| format!("Antigravity {event} hooks are not an array"))?
            .push(entry);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{install_hooks_at_home, read_settings, refresh_installed_hooks_at_home};
    use super::*;

    #[test]
    fn installs_and_refreshes_antigravity_hooks_without_touching_other_groups() {
        let home = tempfile::tempdir().unwrap();
        let path = hooks_path(home.path());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&serde_json::json!({
                "user-hook": {
                    "Stop": [{ "type": "command", "command": "say done" }]
                },
                "polakapi-context-mode": {
                    "PreToolUse": [{
                        "matcher": "run_command",
                        "hooks": [{ "type": "command", "command": "\"/opt/polakapi\" ctx-hook --for agy", "_polakapi": "polakapi-context-mode" }]
                    }]
                }
            }))
            .unwrap(),
        )
        .unwrap();

        refresh_installed_hooks_at_home("/new/polakapi", home.path()).unwrap();
        let root = read_settings(&path).unwrap();
        assert!(root.get(POLAKAPI_HOOK_MARKER).is_none());

        let installed = install_hooks_at_home("agy", "/old/polakapi", home.path()).unwrap();
        assert!(installed.ok);
        assert!(!installed.already_installed);

        let updated = install_hooks_at_home("agy", "/new/polakapi", home.path()).unwrap();
        assert!(updated.ok);
        assert!(updated.already_installed);

        let root = read_settings(&path).unwrap();
        assert_eq!(root["user-hook"]["Stop"][0]["command"], "say done");
        assert_eq!(
            root["polakapi-context-mode"]["PreToolUse"][0]["hooks"][0]["_polakapi"],
            "polakapi-context-mode"
        );
        let managed = &root[POLAKAPI_HOOK_MARKER];
        assert_eq!(managed["SessionStart"].as_array().unwrap().len(), 1);
        assert_eq!(
            managed["SessionStart"][0]["command"],
            "\"/new/polakapi\" capture"
        );
        assert_eq!(managed["PreInvocation"].as_array().unwrap().len(), 1);
        assert_eq!(managed["Stop"].as_array().unwrap().len(), 1);
        assert_eq!(managed["PostToolUse"].as_array().unwrap().len(), 1);
        assert_eq!(managed["PostToolUse"][0]["matcher"], "*");
        assert_eq!(
            managed["PostToolUse"][0]["hooks"][0]["command"],
            "\"/new/polakapi\" capture"
        );
    }

    #[test]
    fn refreshing_adopts_unmarked_antigravity_capture_hooks() {
        let home = tempfile::tempdir().unwrap();
        let path = hooks_path(home.path());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&serde_json::json!({
                "legacy": {
                    "Stop": [
                        { "type": "command", "command": "\"/old/polakapi\" capture" },
                        { "type": "command", "command": "user-stop" }
                    ]
                }
            }))
            .unwrap(),
        )
        .unwrap();

        refresh_installed_hooks_at_home("/new/polakapi", home.path()).unwrap();
        let root = read_settings(&path).unwrap();
        assert_eq!(root["legacy"]["Stop"].as_array().unwrap().len(), 1);
        assert_eq!(root["legacy"]["Stop"][0]["command"], "user-stop");
        assert_eq!(
            root[POLAKAPI_HOOK_MARKER]["Stop"][0]["command"],
            "\"/new/polakapi\" capture"
        );
    }
}
