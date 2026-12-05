use serde::Serialize;
use serde_json::Value;
use std::process::Stdio;
use std::time::Duration;

use crate::platform_command;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityQuotaWindow {
    pub label: String,
    pub kind: String,
    pub used_percent: Option<f64>,
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravitySummary {
    pub available: bool,
    pub message: Option<String>,
    pub tier: Option<String>,
    pub windows: Vec<AntigravityQuotaWindow>,
}

impl AntigravitySummary {
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self {
            available: false,
            message: Some(message.into()),
            tier: None,
            windows: Vec::new(),
        }
    }
}

pub async fn fetch() -> Result<Option<AntigravitySummary>, String> {
    let Some(path) = locate_agy() else {
        return Ok(None);
    };
    let mut command = platform_command::tokio_command(path)?;
    command
        .args(["usage", "--json"])
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(15), command.output())
        .await
        .map_err(|_| "Antigravity quota lookup timed out. Try refreshing usage.".to_string())?
        .map_err(|error| format!("Could not run agy usage: {error}"))?;
    if !output.status.success() {
        return Ok(Some(AntigravitySummary::unavailable(
            "Could not read Antigravity quota. Run `agy usage --json` in a terminal to check your login and connection.",
        )));
    }
    let raw = parse_json_stdout(&output.stdout).ok_or_else(|| {
        "Antigravity returned invalid quota JSON. Update agy and retry.".to_string()
    })?;
    parse_response(&raw).map(Some)
}

fn locate_agy() -> Option<std::path::PathBuf> {
    if let Some(path) = platform_command::find_in_path("agy") {
        return Some(path);
    }
    let home = platform_command::user_home_dir()?;
    let bin = if cfg!(windows) { "agy.exe" } else { "agy" };
    [
        home.join(".local/bin").join(bin),
        home.join(".gemini/antigravity-cli/bin").join(bin),
    ]
    .into_iter()
    .find(|candidate| candidate.is_file())
}

fn parse_json_stdout(stdout: &[u8]) -> Option<Value> {
    if let Ok(value) = serde_json::from_slice::<Value>(stdout) {
        return Some(value);
    }
    let text = std::str::from_utf8(stdout).ok()?;
    text.lines()
        .rev()
        .map(str::trim)
        .filter(|line| line.starts_with('{'))
        .find_map(|line| serde_json::from_str::<Value>(line).ok())
}

fn parse_response(raw: &Value) -> Result<AntigravitySummary, String> {
    let data = raw
        .pointer("/command/data")
        .or_else(|| raw.get("data"))
        .unwrap_or(raw);
    let groups = data
        .get("groups")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            "Antigravity quota format was not recognized. Update agy and retry.".to_string()
        })?;
    let mut windows = Vec::new();
    for group in groups {
        let name = group
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Antigravity");
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let raw_label = bucket
                .get("name")
                .or_else(|| bucket.get("label"))
                .and_then(Value::as_str)
                .unwrap_or("Quota");
            let label = strip_remaining_suffix(raw_label);
            let raw_kind = bucket
                .get("window")
                .or_else(|| bucket.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let id = bucket.get("id").and_then(Value::as_str).unwrap_or("");
            let lower = raw_label.to_ascii_lowercase();
            let kind = match raw_kind {
                "5h" | "five_hour" => "5h",
                "weekly" => "weekly",
                _ if id.ends_with("-5h")
                    || lower.contains("five hour")
                    || lower.contains("5-hour") =>
                {
                    "5h"
                }
                _ if id.ends_with("-weekly") || lower.contains("weekly") => "weekly",
                _ => raw_kind,
            };
            let remaining = bucket.get("remaining_fraction").and_then(Value::as_f64);
            let used_percent = remaining
                .filter(|value| value.is_finite())
                .map(|value| (1.0 - value.clamp(0.0, 1.0)) * 100.0);
            let resets_at = bucket
                .get("reset_time")
                .and_then(Value::as_str)
                .and_then(super::time::iso_to_epoch_seconds)
                .filter(|&ts| ts > 0);
            windows.push(AntigravityQuotaWindow {
                label: format!("{name} · {label}"),
                kind: kind.to_string(),
                used_percent,
                resets_at,
            });
        }
    }
    Ok(AntigravitySummary {
        available: !windows.is_empty(),
        message: windows
            .is_empty()
            .then(|| "No Antigravity quota windows are available for this account.".to_string()),
        tier: data.get("tier").and_then(Value::as_str).map(str::to_string),
        windows,
    })
}

fn strip_remaining_suffix(label: &str) -> &str {
    let trimmed = label.trim();
    trimmed
        .strip_suffix(" Remaining")
        .or_else(|| trimmed.strip_suffix(" remaining"))
        .unwrap_or(trimmed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_native_quota_groups_and_preserves_unknown_limits() {
        let report = parse_response(&json!({ "command": { "data": {
            "tier": "Google AI Pro",
            "groups": [{ "name": "Gemini models", "buckets": [
                { "kind": "5h", "label": "Five Hour Limit", "remaining_fraction": 0.75, "reset_time": "2026-12-04T12:00:00Z" },
                { "kind": "weekly", "label": "Weekly Limit", "remaining_fraction": null }
            ] }]
        } } })).unwrap();
        assert!(report.available);
        assert_eq!(report.tier.as_deref(), Some("Google AI Pro"));
        assert_eq!(report.windows[0].used_percent, Some(25.0));
        assert!(report.windows[0].resets_at.is_some());
        assert_eq!(report.windows[1].used_percent, None);
    }

    #[test]
    fn clamps_fractions_and_rejects_unknown_response_shapes() {
        let report = parse_response(&json!({ "groups": [{ "name": "Models", "buckets": [
            { "label": "Weekly Limit", "remaining_fraction": -1, "reset_time": "bad" },
            { "label": "Five Hour Limit", "remaining_fraction": 2 }
        ] }] }))
        .unwrap();
        assert_eq!(report.windows[0].used_percent, Some(100.0));
        assert_eq!(report.windows[0].kind, "weekly");
        assert_eq!(report.windows[0].resets_at, None);
        assert_eq!(report.windows[1].used_percent, Some(0.0));
        assert_eq!(report.windows[1].kind, "5h");
        assert!(parse_response(&json!({ "error": "not signed in" })).is_err());
        assert!(!parse_response(&json!({ "groups": [] })).unwrap().available);
    }

    #[test]
    fn parses_real_agy_usage_json_with_window_and_name_fields_and_zero_epoch_resets() {
        let raw = json!({
            "conversation_id": "",
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.914486,
                                    "reset_time": "2026-12-11T18:09:28Z"
                                },
                                {
                                    "id": "gemini-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 0.995428,
                                    "reset_time": "2026-12-06T01:09:49Z"
                                }
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 1,
                                    "reset_time": "1970-01-01T00:00:00Z"
                                },
                                {
                                    "id": "3p-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 1,
                                    "reset_time": "1970-01-01T00:00:00Z"
                                }
                            ]
                        }
                    ]
                }
            }
        });
        let report = parse_response(&raw).unwrap();
        assert!(report.available);
        assert_eq!(report.windows.len(), 4);
        assert_eq!(report.windows[0].kind, "weekly");
        assert_eq!(report.windows[0].label, "Gemini Models · Weekly Limit");
        assert!((report.windows[0].used_percent.unwrap() - 8.5514).abs() < 0.01);
        assert!(report.windows[0].resets_at.unwrap() > 0);
        assert_eq!(report.windows[1].kind, "5h");
        assert_eq!(report.windows[1].label, "Gemini Models · Five Hour Limit");
        assert_eq!(report.windows[2].kind, "weekly");
        assert_eq!(report.windows[2].resets_at, None);
        assert_eq!(report.windows[3].kind, "5h");
        assert_eq!(report.windows[3].resets_at, None);
    }
}
