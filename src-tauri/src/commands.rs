use crate::fs::validate_path;
use crate::open::ShellRegistry;
use crate::pty::{spawn_session, PtyStore};
use portable_pty::PtySize;
use std::io::Write;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, Window};

/// Max bytes accepted in a single `pty_write` call. Guards against memory
/// exhaustion from a malicious or runaway frontend loop. 256 KiB is well above
/// any legitimate keystroke / paste while keeping the writer responsive.
const MAX_WRITE_BYTES: usize = 256 * 1024;

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn pty_spawn(
    window: Window,
    store: State<'_, Arc<PtyStore>>,
    cols: u16,
    rows: u16,
    command: Option<String>,
    args: Option<Vec<String>>,
    cwd: Option<String>,
    code_mode: Option<bool>,
) -> Result<String, String> {
    let app = window.app_handle().clone();
    let size = PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    };
    let id = spawn_session(
        app,
        (*store).clone(),
        size,
        command,
        args,
        cwd,
        code_mode.unwrap_or(false),
    )?;
    store.set_owner(&id, window.label());
    Ok(id)
}

#[tauri::command]
pub fn pty_write(store: State<'_, Arc<PtyStore>>, id: String, data: String) -> Result<(), String> {
    if data.len() > MAX_WRITE_BYTES {
        return Err(format!(
            "pty_write payload too large: {} bytes (max {MAX_WRITE_BYTES})",
            data.len()
        ));
    }
    let session = store
        .session(&id)
        .ok_or_else(|| format!("unknown pty: {id}"))?;
    let mut writer = session.writer.lock();
    writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    writer.flush().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn pty_resize(
    store: State<'_, Arc<PtyStore>>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let session = store
        .session(&id)
        .ok_or_else(|| format!("unknown pty: {id}"))?;
    let result = session.master.lock().resize(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    });
    result.map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct PtyAttachment {
    data: String,
    offset: u64,
}

/// Output of a running PTY after `since` (all that is kept when omitted), for
/// a webview taking over its rendering.
#[tauri::command]
pub fn pty_attach(
    store: State<'_, Arc<PtyStore>>,
    id: String,
    since: Option<u64>,
) -> Result<PtyAttachment, String> {
    let session = store
        .session(&id)
        .ok_or_else(|| format!("unknown pty: {id}"))?;
    let (data, offset) = session.replay.lock().since(since);
    Ok(PtyAttachment { data, offset })
}

#[tauri::command]
pub fn pty_kill(store: State<'_, Arc<PtyStore>>, id: String) -> Result<(), String> {
    store.kill_session(&id);
    Ok(())
}

#[tauri::command]
pub fn app_exit(app: AppHandle, store: State<'_, Arc<PtyStore>>) -> Result<(), String> {
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(750));
        std::process::exit(0);
    });
    store.kill_all();
    app.exit(0);
    Ok(())
}

/// Validates a filesystem path on behalf of the workspaces module.
///
/// Returns `Ok(())` if the path exists, is a directory and is readable by the
/// current process. On failure, returns a stable string consumed by
/// `path-validation.ts`: `"not_found" | "not_directory" | "not_readable" |
/// "unknown:<msg>"`.
#[tauri::command]
pub fn fs_validate_path(path: String) -> Result<(), String> {
    validate_path(&path).map_err(|err| err.as_contract_string())
}

/// Creates `parent/name` on disk, runs `git init` inside it and returns the
/// new absolute path so the frontend can register it as a project. The
/// directory is removed again if `git init` fails, so no orphan folder is
/// left behind.
#[tauri::command]
pub fn create_project_folder(parent: String, name: String) -> Result<String, String> {
    let parent_path = std::fs::canonicalize(&parent)
        .map_err(|e| format!("could not resolve parent directory {parent}: {e}"))?;
    if !parent_path.is_dir() {
        return Err(format!("parent is not a directory: {parent}"));
    }
    let name = name.trim();
    if !is_valid_folder_name(name) {
        return Err(format!("invalid folder name: {name}"));
    }
    let dest = parent_path.join(name);
    if dest.exists() {
        return Err(format!("already exists: {}", dest.display()));
    }
    std::fs::create_dir(&dest).map_err(|e| format!("could not create {}: {e}", dest.display()))?;

    let output = std::process::Command::new("git")
        .arg("init")
        .current_dir(&dest)
        .stdin(std::process::Stdio::null())
        .output();
    match output {
        Ok(out) if out.status.success() => Ok(dest.to_string_lossy().to_string()),
        Ok(out) => {
            let _ = std::fs::remove_dir_all(&dest);
            Err(format!(
                "git init failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ))
        }
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dest);
            Err(format!("could not run git init: {e}"))
        }
    }
}

/// Rejects names that would escape the selected parent or are invalid as a
/// single filesystem path component.
fn is_valid_folder_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_project_folder_creates_dir_and_inits_git() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().to_string_lossy().to_string();

        let path = create_project_folder(parent, "my-project".into()).unwrap();

        let dest = std::path::Path::new(&path);
        assert!(dest.is_dir());
        assert!(dest.join(".git").is_dir());
    }

    #[test]
    fn create_project_folder_returns_an_absolute_path_for_a_relative_parent() {
        let current_dir = std::env::current_dir().unwrap();
        let tmp = tempfile::tempdir_in(&current_dir).unwrap();
        let relative_parent = tmp
            .path()
            .strip_prefix(&current_dir)
            .unwrap()
            .to_string_lossy()
            .to_string();

        let path = create_project_folder(relative_parent, "my-project".into()).unwrap();

        assert!(std::path::Path::new(&path).is_absolute());
        assert!(std::path::Path::new(&path).join(".git").is_dir());
    }

    #[test]
    fn create_project_folder_rejects_bad_inputs() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().to_string_lossy().to_string();

        assert!(create_project_folder("/nonexistent-parent".into(), "x".into()).is_err());
        assert!(create_project_folder(parent.clone(), "..".into()).is_err());
        assert!(create_project_folder(parent.clone(), "a/b".into()).is_err());

        std::fs::create_dir(tmp.path().join("taken")).unwrap();
        assert!(create_project_folder(parent, "taken".into()).is_err());
    }
}

/// Opens `path` in the OS file manager (Finder / Explorer / xdg-open).
#[tauri::command]
pub fn open_in_explorer(path: String) -> Result<(), String> {
    crate::open::open_in_explorer(&path)
}

/// Opens `path` in an editor. When `editor` is `None`, the first available
/// binary from the fallback order (agy-ide, code) is used.
#[tauri::command]
pub fn open_in_editor(path: String, editor: Option<String>) -> Result<(), String> {
    crate::open::open_in_editor(&path, editor.as_deref())
}

/// Launches an external terminal window with `path` as the working
/// directory. If a window is already open for that path it is reused.
#[tauri::command]
pub fn open_in_shell(shell: State<'_, ShellRegistry>, path: String) -> Result<(), String> {
    crate::open::open_in_shell(&shell, &path)
}

/// Opens a single file `path` in an editor. Same resolver as
/// [`open_in_editor`], but accepts files (not directories).
#[tauri::command]
pub fn open_file_in_editor(path: String, editor: Option<String>) -> Result<(), String> {
    crate::open::open_file_in_editor(&path, editor.as_deref())
}

/// Opens an http(s) URL in the system browser. Non-web schemes are rejected.
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    crate::open::open_url(&url)
}

/// Opens a local path clicked in a terminal: directories in the file manager,
/// files in the editor.
#[tauri::command]
pub fn open_local_path(path: String, editor: Option<String>) -> Result<(), String> {
    crate::open::open_local_path(&path, editor.as_deref())
}
