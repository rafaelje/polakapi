//! Shared filesystem and timing helpers used by features that persist
//! per-run data under the project tree (e.g. `/adversarial review`) and by
//! stores that need a monotonic epoch timestamp.

use std::path::{Path, PathBuf};

use tauri::Manager;

pub fn is_safe_run_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn epoch_ms_now() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Returns `<app-config>/prompts/` resolving the config dir from the app
/// handle.
pub fn prompts_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("could not resolve app_config_dir: {e}"))?;
    Ok(base.join("prompts"))
}

/// Bundled content of each prompt. Embedded with `include_str!` from
/// `src-tauri/prompts/` at build time.
pub fn bundled_content(name: &str) -> Option<&'static str> {
    match name {
        "adversarial-critic.md" => Some(include_str!("../prompts/adversarial-critic.md")),
        "adversarial-defender.md" => Some(include_str!("../prompts/adversarial-defender.md")),
        _ => None,
    }
}

/// Writes `content` to `target` atomically: temp file in the same dir,
/// rename. If it fails at any step, it does not leave partial files where
/// there used to be a valid one.
pub fn write_atomic(target: &Path, content: &str) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("path without parent dir: {target:?}"))?;
    std::fs::create_dir_all(parent).map_err(|e| format!("could not create {parent:?}: {e}"))?;

    let tmp = parent.join(format!(
        ".{}.tmp",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("prompt")
    ));

    std::fs::write(&tmp, content).map_err(|e| format!("could not write tmp {tmp:?}: {e}"))?;
    std::fs::rename(&tmp, target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("could not rename {tmp:?} -> {target:?}: {e}")
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_run_id_accepts_alphanumeric_dashes_underscores() {
        assert!(is_safe_run_id("run-2026-06-24"));
        assert!(is_safe_run_id("abc_123"));
        assert!(is_safe_run_id("a"));
    }

    #[test]
    fn safe_run_id_rejects_traversal_and_separators() {
        assert!(!is_safe_run_id(""));
        assert!(!is_safe_run_id(".."));
        assert!(!is_safe_run_id("a/b"));
        assert!(!is_safe_run_id("a b"));
        assert!(!is_safe_run_id("a.b"));
        assert!(!is_safe_run_id(&"a".repeat(200)));
    }

    #[test]
    fn write_atomic_creates_target_and_no_tmp_remainder() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("hello.md");
        write_atomic(&target, "content").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "content");

        let leftovers = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with('.'))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn bundled_content_covers_adversarial_prompts() {
        assert!(bundled_content("adversarial-critic.md").is_some());
        assert!(bundled_content("adversarial-defender.md").is_some());
        assert!(bundled_content("anything-else.md").is_none());
    }
}
