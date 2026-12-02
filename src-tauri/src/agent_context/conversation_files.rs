use std::collections::HashMap;
use std::path::{Component, Path};
use std::sync::Arc;

use serde::Serialize;
use tauri::{State, Url};

use crate::pty::PtyStore;

#[derive(Serialize)]
pub struct FileLink {
    path: String,
    href: Url,
}

#[tauri::command(async)]
pub fn conversation_file_links(
    store: State<'_, Arc<PtyStore>>,
    pty_id: String,
    paths: Vec<String>,
) -> HashMap<String, FileLink> {
    let Some(session) = store.session(&pty_id) else {
        return HashMap::new();
    };
    session
        .cwd
        .as_deref()
        .map_or_else(HashMap::new, |cwd| resolve_files(Path::new(cwd), paths))
}

fn resolve_files(cwd: &Path, paths: Vec<String>) -> HashMap<String, FileLink> {
    let Ok(root) = cwd.canonicalize() else {
        return HashMap::new();
    };
    paths
        .into_iter()
        .take(128)
        .filter_map(|name| {
            if name.len() > 4096 || name.contains([':', '\\', '\0']) {
                return None;
            }
            let relative = Path::new(&name);
            if !relative
                .components()
                .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
            {
                return None;
            }
            let file = root.join(relative).canonicalize().ok()?;
            if !file.starts_with(&root) || !file.is_file() {
                return None;
            }
            let href = Url::from_file_path(&file).ok()?;
            Some((
                name,
                FileLink {
                    path: file.to_str()?.to_owned(),
                    href,
                },
            ))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn links_only_existing_files_in_the_pane_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir_all(root.join("bin")).unwrap();
        let script = root.join("bin/review.js");
        fs::write(&script, "").unwrap();
        fs::write(temp.path().join("outside.ts"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(temp.path().join("outside.ts"), root.join("link.ts")).unwrap();

        let paths = [
            "./bin/review.js",
            "missing.js",
            "bin",
            "../outside.ts",
            "link.ts",
            "/bin/sh",
        ];
        let files = resolve_files(&root, paths.map(String::from).into());
        assert_eq!(files.len(), 1);
        let link = &files["./bin/review.js"];
        let expected = script.canonicalize().unwrap();
        assert_eq!(Path::new(&link.path), expected);
        assert_eq!(link.href, Url::from_file_path(expected).unwrap());
    }
}
