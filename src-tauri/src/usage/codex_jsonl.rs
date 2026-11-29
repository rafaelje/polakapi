use parking_lot::Mutex;
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::OnceLock;
use std::time::SystemTime;

use super::file_cache::FileCache;
use super::time::{as_u64, date_from_iso, unknown_date};
use super::{collect_jsonl_files, home_dir, CodexRateLimits, CodexRateWindow, TokenTotals};

// Codex CLI JSONL parsing: per-turn token counts for the daily buckets and
// the newest authoritative `rate_limits` snapshot. See the module doc in
// `usage.rs` for the event shapes.

type CodexUsage = (BTreeMap<String, TokenTotals>, Option<CodexRateLimits>);

#[derive(Default)]
pub(super) struct CodexFileUsage {
    days: BTreeMap<String, TokenTotals>,
    /// The last `rate_limits` snapshot the session reported.
    limits: Option<CodexRateLimits>,
}

pub(super) fn codex_from_default() -> Result<CodexUsage, String> {
    static CACHE: OnceLock<Mutex<FileCache<CodexFileUsage>>> = OnceLock::new();
    let root = home_dir()?.join(".codex/sessions");
    let mut cache = CACHE.get_or_init(Default::default).lock();
    codex_from_dir(&root, &mut cache)
}

fn codex_from_dir(
    root: &Path,
    cache: &mut FileCache<CodexFileUsage>,
) -> Result<CodexUsage, String> {
    if !root.exists() {
        return Ok((BTreeMap::new(), None));
    }
    let mut files = Vec::new();
    collect_jsonl_files(root, &mut files)?;
    cache.sync(&files, |_| true, parse_codex_file);
    let mut days: BTreeMap<String, TokenTotals> = BTreeMap::new();
    for (usage, _) in cache.values(&files) {
        for (date, tokens) in &usage.days {
            days.entry(date.clone()).or_default().add(tokens);
        }
    }
    // Newest session first: the first one that reported limits wins.
    let mut newest_first: Vec<(&CodexFileUsage, SystemTime)> = cache.values(&files).collect();
    newest_first.sort_by_key(|entry| Reverse(entry.1));
    let limits = newest_first
        .into_iter()
        .find_map(|(usage, _)| usage.limits.clone());
    Ok((days, limits))
}

#[cfg(test)]
pub(crate) fn collect_codex_from_dir(root: &Path) -> Result<BTreeMap<String, TokenTotals>, String> {
    codex_from_dir(root, &mut FileCache::default()).map(|(days, _)| days)
}

#[cfg(test)]
pub(crate) fn codex_limits_from_dir(root: &Path) -> Result<Option<CodexRateLimits>, String> {
    codex_from_dir(root, &mut FileCache::default()).map(|(_, limits)| limits)
}

fn parse_codex_file(path: &Path) -> CodexFileUsage {
    let mut parsed = CodexFileUsage::default();
    let Ok(file) = File::open(path) else {
        return parsed;
    };
    // Keep the LAST rate_limits seen in the file: sessions may report the
    // snapshot several times as usage progresses.
    let mut best: Option<(String, CodexRateLimits)> = None;
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        // Only `token_count` events matter and most lines are whole turns,
        // megabytes long; skip those without building their JSON tree.
        if !line.contains("token_count") {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if event.get("type").and_then(Value::as_str) != Some("event_msg") {
            continue;
        }
        let Some(payload) = event.get("payload") else {
            continue;
        };
        if payload.get("type").and_then(Value::as_str) != Some("token_count") {
            continue;
        }
        let timestamp = event.get("timestamp").and_then(Value::as_str);
        if let Some(last) = payload.pointer("/info/last_token_usage") {
            let date = timestamp
                .and_then(date_from_iso)
                .unwrap_or_else(unknown_date);
            let tokens = codex_last_usage_tokens(last);
            parsed.days.entry(date).or_default().add(&tokens);
        }
        let Some(rate_limits) = payload.get("rate_limits") else {
            continue;
        };
        let ts = timestamp.unwrap_or("").to_string();
        let limits = CodexRateLimits {
            plan_type: rate_limits
                .get("plan_type")
                .and_then(Value::as_str)
                .map(str::to_string),
            captured_at: (!ts.is_empty()).then(|| ts.clone()),
            primary: parse_codex_window(rate_limits.get("primary")),
            secondary: parse_codex_window(rate_limits.get("secondary")),
            source: "snapshot".to_string(),
        };
        match &best {
            None => best = Some((ts, limits)),
            Some((prev_ts, _)) if ts >= *prev_ts => best = Some((ts, limits)),
            _ => {}
        }
    }
    parsed.limits = best.map(|(_, limits)| limits);
    parsed
}

fn parse_codex_window(value: Option<&Value>) -> Option<CodexRateWindow> {
    let window = value?;
    if window.is_null() {
        return None;
    }
    let used_percent = window.get("used_percent").and_then(Value::as_f64)?;
    Some(CodexRateWindow {
        used_percent,
        window_minutes: window.get("window_minutes").and_then(Value::as_u64),
        resets_at: window.get("resets_at").and_then(Value::as_i64),
    })
}

fn codex_last_usage_tokens(usage: &Value) -> TokenTotals {
    // Codex reports `input_tokens` as the full input (cached + fresh) and
    // `cached_input_tokens` as the cached subset. Split them so `input` here
    // means fresh input only, matching how Claude reports it.
    let total_input = as_u64(usage.get("input_tokens"));
    let cache_read = as_u64(usage.get("cached_input_tokens")).min(total_input);
    let input = total_input.saturating_sub(cache_read);
    let cache_write = as_u64(usage.get("cache_write_input_tokens"));
    let output = as_u64(usage.get("output_tokens"));
    let reasoning = as_u64(usage.get("reasoning_output_tokens"));
    let mut tokens = TokenTotals {
        input,
        output,
        cache_read,
        cache_write,
        reasoning,
        total: 0,
    };
    tokens.recompute_total();
    tokens
}
