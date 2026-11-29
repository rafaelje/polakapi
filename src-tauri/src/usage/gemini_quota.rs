use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use super::home_dir;

// Gemini CLI plan quota from the Code Assist API, with the CLI's own Google
// login (~/.gemini/oauth_creds.json):
//   POST https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist
//     → current tier and the Code Assist project id
//   POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota
//     → buckets {modelId, remainingFraction, resetTime}
// The login is only read: refreshing it here would race the CLI's own writes
// to oauth_creds.json, so an expired token asks the user to run `gemini`.
// Since June 2026 personal Google accounts are served by Antigravity CLI and
// get no Gemini CLI tier; that is reported as unavailable, not as an error.

const ENDPOINT: &str = "https://cloudcode-pa.googleapis.com/v1internal";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const EXPIRY_MARGIN_MS: i64 = 60_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiSummary {
    /// False when the account has no Gemini CLI quota to show; `message`
    /// then says why.
    pub available: bool,
    pub message: Option<String>,
    pub tier: Option<String>,
    /// One entry per model, most used first.
    pub models: Vec<GeminiModelQuota>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiModelQuota {
    pub model_id: String,
    pub used_percent: f64,
    /// Unix epoch seconds when the bucket resets.
    pub resets_at: Option<i64>,
}

impl GeminiSummary {
    fn unavailable(message: &str, tier: Option<String>) -> Self {
        Self {
            available: false,
            message: Some(message.to_string()),
            tier,
            models: Vec::new(),
        }
    }
}

pub async fn fetch() -> Result<Option<GeminiSummary>, String> {
    let login = tokio::task::spawn_blocking(read_login)
        .await
        .map_err(|error| format!("gemini login lookup failed: {error}"))?;
    let token = match login {
        Login::Missing => return Ok(None),
        Login::Unsupported(message) => return Ok(Some(GeminiSummary::unavailable(message, None))),
        Login::Expired => {
            return Ok(Some(GeminiSummary::unavailable(
                "Gemini login expired. Run `gemini` once to refresh it, then retry.",
                None,
            )))
        }
        Login::Token(token) => token,
    };
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("http client init: {e}"))?;

    let env_project = ["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT_ID"]
        .iter()
        .find_map(|key| std::env::var(key).ok().filter(|v| !v.is_empty()));
    let mut metadata = json!({
        "ideType": "IDE_UNSPECIFIED",
        "platform": "PLATFORM_UNSPECIFIED",
        "pluginType": "GEMINI",
    });
    let mut body = json!({ "metadata": metadata.clone() });
    if let Some(project) = &env_project {
        metadata["duetProject"] = json!(project);
        body = json!({ "cloudaicompanionProject": project, "metadata": metadata });
    }
    let assist = match post(&client, &token, "loadCodeAssist", &body).await? {
        Reply::Ok(value) => value,
        Reply::Status(status, text) => return Ok(Some(status_summary(status, &text, None))),
    };
    let tier = tier_name(&assist);
    if let Some(message) = ineligible_message(&assist) {
        return Ok(Some(GeminiSummary::unavailable(message, tier)));
    }
    let project = env_project.or_else(|| project_id(&assist));
    let body = match &project {
        Some(id) => json!({ "project": id }),
        None => json!({}),
    };
    match post(&client, &token, "retrieveUserQuota", &body).await? {
        Reply::Ok(value) => Ok(Some(parse_quota(&value, tier))),
        Reply::Status(status, text) => Ok(Some(status_summary(status, &text, tier))),
    }
}

enum Login {
    Missing,
    Unsupported(&'static str),
    Expired,
    Token(String),
}

fn gemini_dir() -> Result<PathBuf, String> {
    match std::env::var_os("GEMINI_CLI_HOME").filter(|v| !v.is_empty()) {
        Some(dir) => Ok(PathBuf::from(dir).join(".gemini")),
        None => Ok(home_dir()?.join(".gemini")),
    }
}

fn read_login() -> Login {
    let Ok(dir) = gemini_dir() else {
        return Login::Missing;
    };
    let auth_type = std::fs::read_to_string(dir.join("settings.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|settings| {
            settings
                .pointer("/security/auth/selectedType")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let Ok(raw) = std::fs::read_to_string(dir.join("oauth_creds.json")) else {
        return Login::Missing;
    };
    if let Some(kind) = auth_type.as_deref() {
        if kind != "oauth-personal" {
            return Login::Unsupported(
                "Plan quota needs a Google login; Gemini CLI is set to an API key or Vertex AI.",
            );
        }
    }
    let Ok(creds) = serde_json::from_str::<Value>(&raw) else {
        return Login::Missing;
    };
    login_from_creds(&creds, now_millis())
}

fn login_from_creds(creds: &Value, now_ms: i64) -> Login {
    let Some(token) = creds
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
    else {
        return Login::Missing;
    };
    match creds.get("expiry_date").and_then(Value::as_i64) {
        Some(expiry) if expiry <= now_ms + EXPIRY_MARGIN_MS => Login::Expired,
        _ => Login::Token(token.to_string()),
    }
}

enum Reply {
    Ok(Value),
    Status(u16, String),
}

async fn post(
    client: &reqwest::Client,
    token: &str,
    method: &str,
    body: &Value,
) -> Result<Reply, String> {
    let response = client
        .post(format!("{ENDPOINT}:{method}"))
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .map_err(|e| format!("{method} request failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        return Ok(Reply::Status(status.as_u16(), text));
    }
    response
        .json::<Value>()
        .await
        .map(Reply::Ok)
        .map_err(|e| format!("{method} parse error: {e}"))
}

fn status_summary(status: u16, body: &str, tier: Option<String>) -> GeminiSummary {
    let message = match status {
        401 => "Gemini login expired. Run `gemini` once to refresh it, then retry.",
        403 if body.contains("SUBSCRIPTION_REQUIRED") || body.contains("UNSUPPORTED_CLIENT") => {
            MOVED_TO_ANTIGRAVITY
        }
        403 => "Google rejected the Gemini quota request for this account.",
        429 => "Gemini quota is rate limited. Retry in a few minutes.",
        _ => {
            return GeminiSummary::unavailable(
                &format!("Gemini quota returned HTTP {status}"),
                tier,
            )
        }
    };
    GeminiSummary::unavailable(message, tier)
}

const MOVED_TO_ANTIGRAVITY: &str =
    "No Gemini CLI quota for this account: Google moved personal accounts to Antigravity CLI.";

fn ineligible_message(assist: &Value) -> Option<&'static str> {
    if assist.get("currentTier").is_some_and(|t| !t.is_null()) {
        return None;
    }
    let unsupported = assist
        .get("ineligibleTiers")
        .and_then(Value::as_array)
        .is_some_and(|tiers| {
            tiers.iter().any(|tier| {
                tier.get("reasonCode").and_then(Value::as_str) == Some("UNSUPPORTED_CLIENT")
            })
        });
    unsupported.then_some(MOVED_TO_ANTIGRAVITY)
}

fn tier_name(assist: &Value) -> Option<String> {
    ["paidTier", "currentTier"].iter().find_map(|key| {
        let tier = assist.get(*key)?;
        tier.get("name")
            .or_else(|| tier.get("id"))
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
    })
}

fn project_id(assist: &Value) -> Option<String> {
    let project = assist.get("cloudaicompanionProject")?;
    project
        .as_str()
        .or_else(|| project.get("id").and_then(Value::as_str))
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

pub(crate) fn parse_quota(raw: &Value, tier: Option<String>) -> GeminiSummary {
    // Several buckets can share a model (per token type); the most used one
    // is the limit that bites.
    let mut by_model: BTreeMap<String, GeminiModelQuota> = BTreeMap::new();
    for bucket in raw
        .get("buckets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(fraction) = bucket.get("remainingFraction").and_then(Value::as_f64) else {
            continue;
        };
        let model_id = bucket
            .get("modelId")
            .and_then(Value::as_str)
            .unwrap_or("all models")
            .to_string();
        let used = ((1.0 - fraction) * 100.0).clamp(0.0, 100.0);
        let resets_at = bucket
            .get("resetTime")
            .and_then(Value::as_str)
            .and_then(super::time::iso_to_epoch_seconds);
        let entry = by_model
            .entry(model_id.clone())
            .or_insert(GeminiModelQuota {
                model_id,
                used_percent: used,
                resets_at,
            });
        if used > entry.used_percent {
            entry.used_percent = used;
            entry.resets_at = resets_at;
        }
    }
    let mut models: Vec<GeminiModelQuota> = by_model.into_values().collect();
    models.sort_by(|a, b| b.used_percent.total_cmp(&a.used_percent));
    if models.is_empty() {
        return GeminiSummary::unavailable(
            "Gemini returned no quota buckets for this account.",
            tier,
        );
    }
    GeminiSummary {
        available: true,
        message: None,
        tier,
        models,
    }
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_quota_keeps_most_used_bucket_per_model() {
        let raw = json!({ "buckets": [
            { "modelId": "gemini-2.5-pro", "remainingFraction": 0.75, "resetTime": "2026-11-28T00:00:00Z" },
            { "modelId": "gemini-2.5-pro", "remainingFraction": 0.4, "resetTime": "2026-11-28T01:00:00Z" },
            { "modelId": "gemini-2.5-flash", "remainingFraction": 0.9 }
        ]});
        let summary = parse_quota(&raw, Some("Standard".into()));
        assert!(summary.available);
        assert_eq!(summary.models[0].model_id, "gemini-2.5-pro");
        assert!((summary.models[0].used_percent - 60.0).abs() < 1e-9);
        assert!(summary.models[0].resets_at.is_some());
        assert!((summary.models[1].used_percent - 10.0).abs() < 1e-9);
    }

    #[test]
    fn empty_buckets_are_unavailable() {
        let summary = parse_quota(&json!({}), None);
        assert!(!summary.available);
    }

    #[test]
    fn personal_accounts_without_tier_report_antigravity_move() {
        let assist = json!({ "ineligibleTiers": [{ "reasonCode": "UNSUPPORTED_CLIENT" }] });
        assert_eq!(ineligible_message(&assist), Some(MOVED_TO_ANTIGRAVITY));
        let paid = json!({ "currentTier": { "id": "standard-tier", "name": "Gemini Code Assist Standard" } });
        assert_eq!(ineligible_message(&paid), None);
        assert_eq!(
            tier_name(&paid).as_deref(),
            Some("Gemini Code Assist Standard")
        );
        assert_eq!(
            status_summary(403, "SUBSCRIPTION_REQUIRED", None)
                .message
                .as_deref(),
            Some(MOVED_TO_ANTIGRAVITY)
        );
    }

    #[test]
    fn expired_tokens_are_not_sent() {
        let now = 1_800_000_000_000;
        let creds = json!({ "access_token": "a", "expiry_date": now - 1 });
        assert!(matches!(login_from_creds(&creds, now), Login::Expired));
        let creds = json!({ "access_token": "a", "expiry_date": now + 3_600_000 });
        assert!(matches!(login_from_creds(&creds, now), Login::Token(_)));
        assert!(matches!(login_from_creds(&json!({}), now), Login::Missing));
    }

    #[test]
    fn project_id_accepts_string_or_object() {
        assert_eq!(
            project_id(&json!({ "cloudaicompanionProject": "p1" })).as_deref(),
            Some("p1")
        );
        assert_eq!(
            project_id(&json!({ "cloudaicompanionProject": { "id": "p2" } })).as_deref(),
            Some("p2")
        );
        assert_eq!(project_id(&json!({})), None);
    }
}
