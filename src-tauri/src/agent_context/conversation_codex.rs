use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};

use crate::platform_command;

pub(super) fn source(title: &str, cwd: &str) -> Option<(String, PathBuf)> {
    let root = std::env::var_os("CODEX_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| platform_command::user_home_dir().map(|dir| dir.join(".codex")))?;
    lookup(&root, title, Path::new(cwd))
}

fn lookup(root: &Path, title: &str, cwd: &Path) -> Option<(String, PathBuf)> {
    // Codex shortens its UUID in the window title. Only accept a unique match.
    let prefix = title
        .strip_suffix("...")
        .or_else(|| title.strip_suffix('…'))
        .unwrap_or(title);
    if !(24..=36).contains(&prefix.len())
        || !prefix.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
    {
        return None;
    }
    let db = Connection::open_with_flags(
        root.join("state_5.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    let mut statement = db
        .prepare("SELECT id, cwd, rollout_path FROM threads WHERE id GLOB ?1 LIMIT 2")
        .ok()?;
    let mut rows = statement
        .query([format!("{}*", prefix.to_ascii_lowercase())])
        .ok()?;
    let row = rows.next().ok()??;
    let id: String = row.get(0).ok()?;
    let project = PathBuf::from(row.get::<_, String>(1).ok()?);
    let path = PathBuf::from(row.get::<_, String>(2).ok()?);
    if rows.next().ok()?.is_some() || project.canonicalize().ok()? != cwd.canonicalize().ok()? {
        return None;
    }
    let path = path.canonicalize().ok()?;
    let sessions = root.join("sessions").canonicalize().ok()?;
    (path.starts_with(sessions)
        && path
            .file_name()?
            .to_str()?
            .ends_with(&format!("-{id}.jsonl")))
    .then_some((id, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_only_the_unique_thread_named_by_the_terminal_in_its_project() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let sessions = root.path().join("sessions");
        std::fs::create_dir(&project).unwrap();
        std::fs::create_dir(&sessions).unwrap();
        let db = Connection::open(root.path().join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT)")
            .unwrap();
        let add = |id: &str| {
            let path = sessions.join(format!("rollout-date-{id}.jsonl"));
            std::fs::write(&path, "").unwrap();
            db.execute(
                "INSERT INTO threads VALUES (?1, ?2, ?3)",
                rusqlite::params![id, project.to_str().unwrap(), path.to_str().unwrap()],
            )
            .unwrap();
        };
        let first = "01a23547-d4e4-7902-a9fd-597b71234567";
        let second = "01a23547-f933-7703-8fc1-302101234567";
        add(first);
        add(second);
        assert_eq!(
            lookup(root.path(), "01a23547-d4e4-7902-a9fd-597b7...", &project)
                .unwrap()
                .0,
            first
        );
        assert_eq!(lookup(root.path(), second, &project).unwrap().0, second);
        assert!(lookup(root.path(), second, root.path()).is_none());
        assert!(lookup(root.path(), "Codex", &project).is_none());
        add("01a23547-d4e4-7902-a9fd-597b72345678");
        assert!(lookup(root.path(), "01a23547-d4e4-7902-a9fd-597b7...", &project).is_none());
    }
}
