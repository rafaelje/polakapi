//! Shared git helpers used by `/code-review` and the "Create worktree" flow.
//!
//! The public surface is intentionally small: [`validate_repo_path`] rejects
//! anything that is not a git working tree, [`detect_base_ref_sync`] resolves
//! the natural base ref (`origin/HEAD` → `main` → `master`), and the
//! repository helpers re-exported below are reused across commands.

mod repository;

use repository::origin_head;
pub(crate) use repository::{
    current_branch, is_safe_git_ref, merge_base, ref_exists, rev_parse_verify, validate_repo_path,
};

pub(crate) fn detect_base_ref_sync(project_path: &str) -> Result<String, String> {
    let project = validate_repo_path(project_path)?;

    let head_ref = current_branch(&project)?;

    // origin/HEAD as symbolic ref — the CI-common setup.
    if let Some(name) = origin_head(&project)? {
        if name != head_ref {
            return Ok(name);
        }
    }

    for candidate in ["main", "master"] {
        if ref_exists(&project, candidate)? && candidate != head_ref {
            return Ok(candidate.to_string());
        }
    }

    Err(
        "could not detect a base ref (no origin/HEAD, no main, no master, or you are already on it)"
            .to_string(),
    )
}

#[cfg(test)]
mod tests;
