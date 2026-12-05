use std::{fs, process::Command};

#[test]
fn install_hooks_preserves_files_that_cannot_be_read_as_text() {
    for (cli, filename) in [
        ("agy", ".gemini/config/hooks.json"),
        ("claude", ".claude/settings.json"),
        ("codex", ".codex/hooks.json"),
    ] {
        let home = tempfile::tempdir().unwrap();
        let mut path = home.path().to_path_buf();
        path.extend(filename.split('/'));
        let install = || {
            Command::new(env!("CARGO_BIN_EXE_polakapi"))
                .args(["install-hooks", cli])
                .env("HOME", home.path())
                .env("USERPROFILE", home.path())
                .output()
                .unwrap()
        };
        let fresh = install();
        assert!(fresh.status.success());
        assert!(path.is_file());

        let original = b"{\"user-hook\":\"\xff\"}";
        fs::write(&path, original).unwrap();
        let output = install();
        assert_eq!(output.status.code(), Some(1), "{cli}");
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(path.to_str().unwrap()), "{cli}: {stderr}");
        assert_eq!(fs::read(&path).unwrap(), original);

        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        let sentinel = path.join("user-data");
        fs::write(&sentinel, original).unwrap();
        let output = install();
        assert_eq!(output.status.code(), Some(1), "{cli}");
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).starts_with("install-hooks: read "));
        assert_eq!(fs::read(&sentinel).unwrap(), original);
    }
}
