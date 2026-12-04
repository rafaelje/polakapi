use serde::Serialize;
use serde_json::Value;

#[derive(Default, Serialize)]
pub struct Settings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) access: Option<String>,
}

impl Settings {
    pub(super) fn observe(&mut self, record: &Value, codex: bool) {
        let kind = record["type"].as_str();
        if codex {
            let payload = &record["payload"];
            let settings = match kind {
                Some("turn_context") => payload,
                Some("event_msg") if payload["type"] == "thread_settings_applied" => {
                    &payload["thread_settings"]
                }
                _ => return,
            };
            let mode = &settings["collaboration_mode"]["settings"];
            if let Some(model) = settings["model"]
                .as_str()
                .or_else(|| mode["model"].as_str())
            {
                self.model = Some(model.into());
            }
            if let Some(effort) = settings
                .get("effort")
                .or(settings.get("reasoning_effort"))
                .or(mode.get("reasoning_effort"))
            {
                self.effort = Some(effort.as_str().unwrap_or("default").into());
            }
            if let Some(access) = codex_access(settings) {
                self.access = Some(
                    if settings["approvals_reviewer"] == "auto_review"
                        && !matches!(
                            access,
                            "read-only"
                                | ":read-only"
                                | "danger-full-access"
                                | ":danger-full-access"
                        )
                    {
                        "auto-review"
                    } else {
                        access
                    }
                    .into(),
                );
            }
        } else if record["isSidechain"] != true && record["isMeta"] != true {
            match kind {
                Some("permission-mode" | "user") => {
                    if let Some(mode) = record["permissionMode"].as_str() {
                        self.access = Some(mode.into());
                    }
                }
                Some("assistant") if record["isApiErrorMessage"] != true => {
                    if let Some(model) = record["message"]["model"]
                        .as_str()
                        .filter(|s| !s.is_empty() && !s.starts_with('<'))
                    {
                        self.model = Some(model.into());
                        if let Some(effort) = record["perTurnEffort"]
                            .as_str()
                            .or(record["effort"].as_str())
                        {
                            self.effort = Some(effort.into());
                        } else if record.get("effort").is_some() {
                            self.effort = Some("default".into());
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

fn codex_access(settings: &Value) -> Option<&str> {
    let sandbox = &settings["sandbox_policy"];
    if let Some(policy) = sandbox["type"].as_str().or(sandbox.as_str()) {
        return Some(policy);
    }
    let profile = &settings["permission_profile"];
    match profile["type"].as_str()? {
        "disabled" => Some("danger-full-access"),
        "external" => Some("external-sandbox"),
        "managed" => {
            let fs = &profile["file_system"];
            let read_only = fs["type"] == "restricted"
                && fs["entries"].as_array().is_some_and(|entries| {
                    entries
                        .iter()
                        .all(|entry| matches!(entry["access"].as_str(), Some("read" | "none")))
                });
            Some(if read_only {
                "read-only"
            } else {
                settings["active_permission_profile"]["id"]
                    .as_str()
                    .unwrap_or("managed")
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codex_uses_effective_sandbox_and_applies_settings_only_events() {
        let mut meta = Settings::default();
        meta.observe(
            &json!({"type":"turn_context","payload":{
                "model":"gpt-a","collaboration_mode":{"settings":{"reasoning_effort":null}},
                "approval_policy":"never","sandbox_policy":{"type":"workspace-write"}
            }}),
            true,
        );
        assert_eq!(
            serde_json::to_value(&meta).unwrap(),
            json!({"model":"gpt-a","effort":"default","access":"workspace-write"})
        );
        meta.observe(&json!({"type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{
            "model":"gpt-b","reasoning_effort":"high","sandbox_policy":{"type":"danger-full-access"}
        }}}), true);
        assert_eq!(
            serde_json::to_value(&meta).unwrap(),
            json!({"model":"gpt-b","effort":"high","access":"danger-full-access"})
        );
    }

    #[test]
    fn translates_updated_profiles_and_keeps_managed_profiles_distinct_from_full_access() {
        for (profile, expected) in [
            (json!({"type":"disabled"}), "danger-full-access"),
            (json!({"type":"external"}), "external-sandbox"),
            (
                json!({"type":"managed","file_system":{"type":"restricted","entries":[{"access":"read"}]}}),
                "read-only",
            ),
            (
                json!({"type":"managed","file_system":{"type":"unrestricted"}}),
                "managed",
            ),
        ] {
            assert_eq!(
                codex_access(&json!({"permission_profile":profile})),
                Some(expected)
            );
        }
    }

    #[test]
    fn claude_uses_the_main_session_and_tracks_permission_mode_changes() {
        let mut meta = Settings::default();
        for record in [
            json!({"type":"user","permissionMode":"acceptEdits"}),
            json!({"type":"assistant","effort":"medium","perTurnEffort":"high","message":{"model":"claude-opus"}}),
            json!({"type":"assistant","isSidechain":true,"effort":"low","message":{"model":"claude-haiku"}}),
            json!({"type":"assistant","message":{"model":"<synthetic>"}}),
            json!({"type":"permission-mode","permissionMode":"bypassPermissions"}),
        ] {
            meta.observe(&record, false);
        }
        assert_eq!(
            serde_json::to_value(meta).unwrap(),
            json!({"model":"claude-opus","effort":"high","access":"bypassPermissions"})
        );
    }
}
