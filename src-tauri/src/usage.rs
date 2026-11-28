use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::platform_command;

mod claude_oauth;
mod codex_jsonl;
mod codex_oauth;
mod cursor_api;
mod file_cache;
mod gemini_quota;
mod gemini_sessions;
mod time;
pub use claude_oauth::ClaudeAuthoritative;
pub use cursor_api::CursorSummary;
pub use gemini_quota::GeminiSummary;

use codex_jsonl::codex_from_default;
#[cfg(test)]
pub(crate) use codex_jsonl::{codex_limits_from_dir, collect_codex_from_dir};
use file_cache::FileCache;
use gemini_sessions::collect_gemini_from_default;
#[cfg(test)]
pub(crate) use gemini_sessions::{collect_gemini_from_dir, gemini_tokens};
use time::{as_u64, date_from_iso, unknown_date};

#[cfg(test)]
pub(crate) use time::iso_to_epoch_seconds;
#[cfg(not(test))]
use time::iso_to_epoch_seconds;

// Aggregates local token usage for Claude Code and Codex CLI by parsing the
// JSONL session files each CLI writes to disk.
//
// Sources:
//   - Claude Code: ~/.claude/projects/**/*.jsonl. Each assistant turn stores
//     `message.usage.{input,output,cache_creation_input,cache_read_input}_tokens`
//     with `message.id` and `message.model`. The same usage block often repeats
//     across consecutive assistant lines of the same request, so we dedup by
//     `message.id` per file to avoid double-counting.
//   - Codex CLI: ~/.codex/sessions/**/*.jsonl. Each turn emits
//     `type:"event_msg" payload:{type:"token_count", info:{last_token_usage},
//     rate_limits:{primary,secondary,plan_type,...}}`. `last_token_usage` is
//     per-turn (not cumulative); `rate_limits` is authoritative and comes
//     straight from OpenAI, so we surface the most recent one as-is.
//   - Gemini CLI: ~/.gemini/tmp/<project>/chats/ session recordings (JSON or
//     JSONL depending on the CLI version); see `gemini_sessions`.
//   - Cursor: no local session ledger — daily tokens and plan usage come from
//     the cursor.com dashboard API using the local Cursor login (see
//     `cursor_api`).

const CLAUDE_BLOCK_SECONDS: i64 = 5 * 60 * 60;

#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TokenTotals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub reasoning: u64,
    pub total: u64,
}

impl TokenTotals {
    fn recompute_total(&mut self) {
        self.total = self
            .input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write);
    }

    fn add(&mut self, other: &TokenTotals) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.reasoning = self.reasoning.saturating_add(other.reasoning);
        self.recompute_total();
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DailyBucket {
    pub date: String,
    pub claude: TokenTotals,
    pub codex: TokenTotals,
    pub cursor: TokenTotals,
    pub gemini: TokenTotals,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTotals {
    pub claude: TokenTotals,
    pub codex: TokenTotals,
    pub cursor: TokenTotals,
    pub gemini: TokenTotals,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWarning {
    pub provider: String,
    pub message: String,
}

/// Rate-limit snapshot Codex received from OpenAI. Comes either from a live
/// fetch against Codex's backend usage endpoint or from the most recent
/// `event_msg`/`token_count` event across all Codex JSONL sessions.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateLimits {
    /// Server-reported plan name (e.g. "prolite", "plus", "pro"). Verbatim.
    pub plan_type: Option<String>,
    /// UTC timestamp (ISO 8601, seconds precision) of the snapshot's source
    /// event. Only present for JSONL snapshots; live fetches leave it unset.
    pub captured_at: Option<String>,
    pub primary: Option<CodexRateWindow>,
    pub secondary: Option<CodexRateWindow>,
    /// "live" when refreshed from the API, "snapshot" when read from JSONL.
    pub source: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateWindow {
    pub used_percent: f64,
    /// Window duration Codex reports.
    pub window_minutes: Option<u64>,
    /// Unix epoch seconds when the window resets.
    pub resets_at: Option<i64>,
}

/// Rolling 5-hour Claude Code "billing block": tokens attributed to the
/// current block (first message in the last 5h) and the block boundaries.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeBlock {
    /// Unix epoch seconds of the first message of the active block.
    pub started_at: i64,
    /// Unix epoch seconds when the block expires (started_at + 5h).
    pub ends_at: i64,
    pub tokens: TokenTotals,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    /// Daily buckets, sorted newest first.
    pub daily: Vec<DailyBucket>,
    pub totals: ProviderTotals,
    pub warnings: Vec<UsageWarning>,
    /// Authoritative Codex rate limits from the newest JSONL event, if any.
    pub codex_limits: Option<CodexRateLimits>,
    /// Current 5-hour Claude Code block, if the CLI has been used in the
    /// last 5 hours.
    pub claude_block: Option<ClaudeBlock>,
    /// Authoritative Claude Code usage snapshot from the OAuth usage endpoint.
    /// Uses the same OAuth token Claude Code itself uses; `None` when the
    /// user isn't signed in locally or the request failed.
    pub claude_authoritative: Option<ClaudeAuthoritative>,
    /// Cursor plan usage from the cursor.com dashboard API; `None` when no
    /// local Cursor login (IDE or cursor-agent) was found.
    pub cursor_summary: Option<CursorSummary>,
    /// Gemini CLI plan quota from the Code Assist API; `None` when no local
    /// Gemini login was found.
    pub gemini_summary: Option<GeminiSummary>,
    /// Server-reported "now" seconds so the UI countdown stays aligned with
    /// the Rust timestamps we returned above.
    pub now_seconds: i64,
}

#[tauri::command]
pub async fn usage_summary() -> Result<UsageReport, String> {
    let claude_local = tokio::task::spawn_blocking(claude_from_default);
    let codex_local = tokio::task::spawn_blocking(codex_from_default);
    let gemini_daily = tokio::task::spawn_blocking(collect_gemini_from_default);
    let claude_authoritative = claude_oauth::fetch();
    let codex_authoritative = codex_oauth::fetch();
    let cursor_data = cursor_api::fetch();
    let gemini_quota = gemini_quota::fetch();
    let (
        claude_local,
        codex_local,
        gemini_daily,
        claude_authoritative,
        codex_authoritative,
        cursor_data,
        gemini_quota,
    ) = tokio::join!(
        claude_local,
        codex_local,
        gemini_daily,
        claude_authoritative,
        codex_authoritative,
        cursor_data,
        gemini_quota
    );

    let mut merged: BTreeMap<String, DailyBucket> = BTreeMap::new();
    let mut totals = ProviderTotals::default();
    let mut warnings = Vec::new();

    let mut claude_block = None;
    match claude_local.unwrap_or_else(|error| Err(format!("claude task failed: {error}"))) {
        Ok((days, block)) => {
            claude_block = block;
            for (date, tokens) in days {
                let bucket = merged.entry(date.clone()).or_insert_with(|| DailyBucket {
                    date,
                    claude: TokenTotals::default(),
                    codex: TokenTotals::default(),
                    cursor: TokenTotals::default(),
                    gemini: TokenTotals::default(),
                });
                bucket.claude.add(&tokens);
                totals.claude.add(&tokens);
            }
        }
        Err(message) => warnings.push(UsageWarning {
            provider: "claude".to_string(),
            message,
        }),
    }

    let mut snapshot_limits = None;
    match codex_local.unwrap_or_else(|error| Err(format!("codex task failed: {error}"))) {
        Ok((days, limits)) => {
            snapshot_limits = limits;
            for (date, tokens) in days {
                let bucket = merged.entry(date.clone()).or_insert_with(|| DailyBucket {
                    date,
                    claude: TokenTotals::default(),
                    codex: TokenTotals::default(),
                    cursor: TokenTotals::default(),
                    gemini: TokenTotals::default(),
                });
                bucket.codex.add(&tokens);
                totals.codex.add(&tokens);
            }
        }
        Err(message) => warnings.push(UsageWarning {
            provider: "codex".to_string(),
            message,
        }),
    }

    match gemini_daily.unwrap_or_else(|error| Err(format!("gemini task failed: {error}"))) {
        Ok(days) => {
            for (date, tokens) in days {
                let bucket = merged.entry(date.clone()).or_insert_with(|| DailyBucket {
                    date,
                    claude: TokenTotals::default(),
                    codex: TokenTotals::default(),
                    cursor: TokenTotals::default(),
                    gemini: TokenTotals::default(),
                });
                bucket.gemini.add(&tokens);
                totals.gemini.add(&tokens);
            }
        }
        Err(message) => warnings.push(UsageWarning {
            provider: "gemini".to_string(),
            message,
        }),
    }

    let cursor_summary = match cursor_data {
        Ok(Some(data)) => {
            for message in data.warnings {
                warnings.push(UsageWarning {
                    provider: "cursor".to_string(),
                    message,
                });
            }
            for (date, tokens) in data.daily {
                let bucket = merged.entry(date.clone()).or_insert_with(|| DailyBucket {
                    date,
                    claude: TokenTotals::default(),
                    codex: TokenTotals::default(),
                    cursor: TokenTotals::default(),
                    gemini: TokenTotals::default(),
                });
                bucket.cursor.add(&tokens);
                totals.cursor.add(&tokens);
            }
            data.summary
        }
        Ok(None) => None,
        Err(message) => {
            warnings.push(UsageWarning {
                provider: "cursor".to_string(),
                message,
            });
            None
        }
    };

    let mut daily: Vec<DailyBucket> = merged.into_values().collect();
    // Newest first for the UI's "last N days" slice.
    daily.sort_by(|a, b| b.date.cmp(&a.date));

    // Prefer the live authoritative fetch when available; the JSONL snapshot
    // is our fallback for offline / unsigned-in users. Warnings from the
    // live path are surfaced so a broken auth can be diagnosed.
    let live_limits = match codex_authoritative {
        Ok(Some(live)) => Some(codex_oauth::as_rate_limits(&live)),
        Ok(None) => None,
        Err(message) => {
            warnings.push(UsageWarning {
                provider: "codex".to_string(),
                message,
            });
            None
        }
    };
    let codex_limits = live_limits.or(snapshot_limits);
    let claude_authoritative = match claude_authoritative {
        Ok(value) => value,
        Err(message) => {
            warnings.push(UsageWarning {
                provider: "claude".to_string(),
                message,
            });
            None
        }
    };

    let gemini_summary = match gemini_quota {
        Ok(value) => value,
        Err(message) => {
            warnings.push(UsageWarning {
                provider: "gemini".to_string(),
                message,
            });
            None
        }
    };

    Ok(UsageReport {
        daily,
        totals,
        warnings,
        codex_limits,
        claude_block,
        claude_authoritative,
        cursor_summary,
        gemini_summary,
        now_seconds: now_seconds(),
    })
}

fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn home_dir() -> Result<PathBuf, String> {
    platform_command::user_home_dir()
        .ok_or_else(|| "user home directory is unavailable".to_string())
}

type ClaudeUsage = (BTreeMap<String, TokenTotals>, Option<ClaudeBlock>);

/// What one Claude session file contributes: its daily totals, and the lines
/// from `window_start` on, which is all the 5-hour block ever looks at.
#[derive(Default)]
struct ClaudeFileUsage {
    days: BTreeMap<String, TokenTotals>,
    window_start: i64,
    /// Timestamp of every line in the window, with or without usage.
    activity: Vec<i64>,
    usage_lines: Vec<ClaudeUsageLine>,
}

struct ClaudeUsageLine {
    timestamp: i64,
    /// The line's `message.id`, numbered per file.
    message: Option<u32>,
    tokens: TokenTotals,
}

fn claude_from_default() -> Result<ClaudeUsage, String> {
    static CACHE: OnceLock<Mutex<FileCache<ClaudeFileUsage>>> = OnceLock::new();
    let root = home_dir()?.join(".claude/projects");
    let mut cache = CACHE.get_or_init(Default::default).lock();
    claude_from_dir(&root, now_seconds(), &mut cache)
}

fn claude_from_dir(
    root: &Path,
    now: i64,
    cache: &mut FileCache<ClaudeFileUsage>,
) -> Result<ClaudeUsage, String> {
    if !root.exists() {
        // Absence of the store is fine: the CLI may not be installed yet.
        return Ok((BTreeMap::new(), None));
    }
    let mut files = Vec::new();
    collect_jsonl_files(root, &mut files)?;
    let cutoff = now - CLAUDE_BLOCK_SECONDS;
    cache.sync(
        &files,
        |usage| usage.window_start <= cutoff,
        |path| parse_claude_file(path, cutoff),
    );
    let mut days: BTreeMap<String, TokenTotals> = BTreeMap::new();
    for (usage, _) in cache.values(&files) {
        for (date, tokens) in &usage.days {
            days.entry(date.clone()).or_default().add(tokens);
        }
    }
    let block = claude_block(cache.values(&files).map(|(usage, _)| usage), now);
    Ok((days, block))
}

#[cfg(test)]
pub(crate) fn collect_claude_from_dir(
    root: &Path,
) -> Result<BTreeMap<String, TokenTotals>, String> {
    claude_from_dir(root, now_seconds(), &mut FileCache::default()).map(|(days, _)| days)
}

#[cfg(test)]
pub(crate) fn claude_block_from_dir(root: &Path, now: i64) -> Result<Option<ClaudeBlock>, String> {
    claude_from_dir(root, now, &mut FileCache::default()).map(|(_, block)| block)
}

fn claude_block<'a>(
    files: impl Iterator<Item = &'a ClaudeFileUsage>,
    now: i64,
) -> Option<ClaudeBlock> {
    let cutoff = now - CLAUDE_BLOCK_SECONDS;
    // Two parallel streams: `activity` covers ANY timestamped line so we can
    // pin the block start to the same instant Claude Code itself uses
    // (the first user message of the session, not the first assistant reply).
    // `usage_events` is the subset that carried token counters.
    let mut activity: Vec<i64> = Vec::new();
    let mut usage_events: Vec<(i64, TokenTotals)> = Vec::new();
    for file in files {
        activity.extend(file.activity.iter().filter(|ts| **ts >= cutoff));
        let mut seen: HashSet<u32> = HashSet::new();
        for line in &file.usage_lines {
            if line.timestamp < cutoff {
                continue;
            }
            if line.message.is_some_and(|id| !seen.insert(id)) {
                continue;
            }
            usage_events.push((line.timestamp, line.tokens));
        }
    }
    activity.sort_unstable();
    let started_at = activity
        .into_iter()
        .find(|ts| *ts + CLAUDE_BLOCK_SECONDS > now)?;
    let end = started_at + CLAUDE_BLOCK_SECONDS;
    let mut tokens = TokenTotals::default();
    for (ts, ev_tokens) in usage_events {
        if ts >= started_at && ts < end {
            tokens.add(&ev_tokens);
        }
    }
    Some(ClaudeBlock {
        started_at,
        ends_at: end,
        tokens,
    })
}

fn collect_jsonl_files(dir: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = std::fs::read_dir(dir)
        .map_err(|error| format!("could not read {}: {error}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("could not read directory entry: {error}"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| format!("could not inspect {}: {error}", entry.path().display()))?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            collect_jsonl_files(&entry.path(), files)?;
        } else if entry.path().extension().is_some_and(|ext| ext == "jsonl") {
            files.push(entry.path());
        }
    }
    Ok(())
}

fn parse_claude_file(path: &Path, window_start: i64) -> ClaudeFileUsage {
    let mut parsed = ClaudeFileUsage {
        window_start,
        ..Default::default()
    };
    let Ok(file) = File::open(path) else {
        return parsed;
    };
    // Message ids often repeat across consecutive assistant lines of the same
    // request. Dedup per-file so we count each request once.
    let mut messages: HashMap<String, u32> = HashMap::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let timestamp = event.get("timestamp").and_then(Value::as_str);
        // Any timestamped event counts as activity for pinning block start:
        // Claude Code's 5-hour session starts when the user sends the first
        // message of the session, not when the model first replies.
        let in_window = timestamp
            .and_then(iso_to_epoch_seconds)
            .filter(|ts| *ts >= window_start);
        if let Some(ts) = in_window {
            parsed.activity.push(ts);
        }
        let Some(usage) = event.pointer("/message/usage") else {
            continue;
        };
        let tokens = claude_usage_tokens(usage);
        let (message, repeated) = match event.pointer("/message/id").and_then(Value::as_str) {
            Some(id) => {
                let next = messages.len() as u32;
                match messages.entry(id.to_string()) {
                    Entry::Occupied(entry) => (Some(*entry.get()), true),
                    Entry::Vacant(entry) => (Some(*entry.insert(next)), false),
                }
            }
            None => (None, false),
        };
        if let Some(ts) = in_window {
            parsed.usage_lines.push(ClaudeUsageLine {
                timestamp: ts,
                message,
                tokens,
            });
        }
        if repeated {
            continue;
        }
        let date = timestamp
            .and_then(date_from_iso)
            .unwrap_or_else(unknown_date);
        parsed.days.entry(date).or_default().add(&tokens);
    }
    parsed
}

fn claude_usage_tokens(usage: &Value) -> TokenTotals {
    let input = as_u64(usage.get("input_tokens"));
    let output = as_u64(usage.get("output_tokens"));
    let cache_read = as_u64(usage.get("cache_read_input_tokens"));
    let cache_write = as_u64(usage.get("cache_creation_input_tokens"));
    let reasoning = as_u64(usage.pointer("/output_tokens_details/thinking_tokens"));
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

#[cfg(test)]
mod tests;
