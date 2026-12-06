use serde::Serialize;
use serde_json::Value;

#[derive(Default, Serialize)]
pub(super) struct ContextUsage {
    pub used: Option<u64>,
    pub limit: Option<u64>,
    estimated: bool,
}

impl ContextUsage {
    pub(super) fn from_record(record: &Value, codex: bool) -> Option<Self> {
        if codex {
            let payload = &record["payload"];
            if record["type"] == "compacted"
                || (record["type"] == "event_msg" && payload["type"] == "context_compacted")
            {
                return Some(Self::default());
            }
            if record["type"] != "event_msg" || payload["type"] != "token_count" {
                return None;
            }
            let info = &payload["info"];
            let usage = &info["last_token_usage"];
            let used = usage["total_tokens"].as_u64().or_else(|| {
                Some(
                    usage["input_tokens"]
                        .as_u64()?
                        .saturating_add(usage["output_tokens"].as_u64().unwrap_or(0)),
                )
            })?;
            return Some(Self {
                used: Some(used),
                limit: info["model_context_window"].as_u64().filter(|&n| n > 0),
                estimated: false,
            });
        }
        if record["isSidechain"] == true || record["isMeta"] == true {
            return None;
        }
        if record["type"] == "system" && record["subtype"] == "compact_boundary" {
            return Some(Self::default());
        }
        let message = &record["message"];
        let model = message["model"].as_str();
        if record["type"] != "assistant"
            || record["isApiErrorMessage"] == true
            || model.is_some_and(|name| name.starts_with('<'))
        {
            return None;
        }
        let usage = &message["usage"];
        let used = usage["input_tokens"]
            .as_u64()?
            .saturating_add(usage["cache_read_input_tokens"].as_u64().unwrap_or(0))
            .saturating_add(usage["cache_creation_input_tokens"].as_u64().unwrap_or(0));
        let limit = model
            .map(|name| super::claude_context_limit(Some(name)))
            .filter(|&n| n > 0);
        Some(Self {
            used: Some(used),
            limit,
            estimated: limit.is_some(),
        })
    }
}
