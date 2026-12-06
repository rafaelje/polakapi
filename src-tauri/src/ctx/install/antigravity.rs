use super::{hook_command, is_managed, HOOK_TIMEOUT_SECS, MARKER, MARKER_KEY};
use serde_json::{json, Value};

const GROUP: &str = "polakapi-context-mode";

pub(super) fn apply(root: &mut Value, bin: &str, enabled: bool) -> Result<(), String> {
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
                if matches!(event.as_str(), "PreToolUse" | "PostToolUse") {
                    if let Some(handlers) = entry.get_mut("hooks").and_then(Value::as_array_mut) {
                        let before = handlers.len();
                        handlers.retain(|handler| !is_managed(handler));
                        let changed = before != handlers.len();
                        touched |= changed;
                        return !changed || !handlers.is_empty();
                    }
                    true
                } else if is_managed(entry) {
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
    if !enabled {
        return Ok(());
    }

    let events = groups
        .entry(GROUP)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| format!("Antigravity hook group {GROUP} is not a JSON object"))?;
    let command = hook_command(bin, "agy");
    let handler = json!({
        "type": "command", "command": command,
        "timeout": HOOK_TIMEOUT_SECS, MARKER_KEY: MARKER,
    });
    for (event, entry) in [
        (
            "PreToolUse",
            json!({ "matcher": "run_command", "hooks": [handler.clone()] }),
        ),
        ("PreInvocation", handler.clone()),
        ("SessionStart", handler),
    ] {
        events
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| format!("Antigravity {event} hooks are not an array"))?
            .push(entry);
    }
    Ok(())
}
