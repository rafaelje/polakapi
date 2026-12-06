use super::*;

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn antigravity_syncs_native_groups_idempotently_and_follows_its_toggle() {
    let home = tempfile::tempdir().unwrap();
    let config = CtxConfig {
        enabled: true,
        clis: vec!["agy".into()],
        ..Default::default()
    };
    let path = home.path().join(".gemini/config/hooks.json");
    let result = sync_home(home.path(), "/opt/polakapi", &config).unwrap();
    assert!(result.agy_hooks && result.changed);
    assert!(!result.claude_hooks && !result.cursor_hooks && !result.codex_hooks);
    let root = read(&path);
    assert_eq!(
        root["polakapi-context-mode"]["PreToolUse"][0]["matcher"],
        "run_command"
    );
    assert_eq!(
        root["polakapi-context-mode"]["PreInvocation"][0]["command"],
        "'/opt/polakapi' ctx-hook --for agy"
    );
    assert_eq!(
        root["polakapi-context-mode"]["SessionStart"][0]["command"],
        "'/opt/polakapi' ctx-hook --for agy"
    );
    assert!(!home
        .path()
        .join(".gemini/antigravity-cli/settings.json")
        .exists());
    assert!(
        !sync_home(home.path(), "/opt/polakapi", &config)
            .unwrap()
            .changed
    );
    sync_home(home.path(), "/new/polakapi", &config).unwrap();
    assert_eq!(
        read(&path)["polakapi-context-mode"]["PreToolUse"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        read(&path)["polakapi-context-mode"]["SessionStart"][0]["command"],
        "'/new/polakapi' ctx-hook --for agy"
    );
    sync_home(home.path(), "/new/polakapi", &CtxConfig::default()).unwrap();
    assert_eq!(read(&path), json!({}));
    assert!(
        !sync_home(home.path(), "/new/polakapi", &CtxConfig::default())
            .unwrap()
            .changed
    );
}

#[test]
fn antigravity_preserves_user_hooks_and_removes_only_its_handlers() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("hooks.json");
    let user = json!({ "enabled": false, "PreInvocation": [{"command":"my-context"}] });
    let original = json!({
        "user-context": user,
        "polakapi-context-mode": {
            "SessionStart": [{"command":"my-start"}],
            "PreToolUse": [{"matcher":"run_command", "hooks":[{"command":"my-guard"}]}],
        },
    });
    std::fs::write(&path, original.to_string()).unwrap();
    sync_file(&path, "/old/polakapi", true, Format::Antigravity).unwrap();
    let mut root = read(&path);
    root["polakapi-context-mode"]["SessionStart"][1]
        .as_object_mut()
        .unwrap()
        .remove(MARKER_KEY);
    root["polakapi-context-mode"]["PreToolUse"][1]["hooks"][0]
        .as_object_mut()
        .unwrap()
        .remove(MARKER_KEY);
    std::fs::write(&path, root.to_string()).unwrap();
    sync_file(&path, "/new/polakapi", true, Format::Antigravity).unwrap();
    assert_eq!(read(&path)["user-context"], user);
    assert_eq!(
        read(&path)["polakapi-context-mode"]["PreToolUse"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    sync_file(&path, "/new/polakapi", false, Format::Antigravity).unwrap();
    assert_eq!(read(&path), original);
}

#[test]
fn antigravity_never_overwrites_invalid_hook_files_or_creates_disabled_ones() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("hooks.json");
    assert!(!sync_file(&path, "/opt/polakapi", false, Format::Antigravity).unwrap());
    assert!(!path.exists());
    for invalid in ["{broken", "[]", "{\"polakapi-context-mode\":42}"] {
        std::fs::write(&path, invalid).unwrap();
        assert!(sync_file(&path, "/opt/polakapi", true, Format::Antigravity).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
    }
}

#[test]
fn malformed_antigravity_hooks_file_does_not_block_other_provider_syncs() {
    let home = tempfile::tempdir().unwrap();
    let agy_path = home.path().join(".gemini/config/hooks.json");
    std::fs::create_dir_all(agy_path.parent().unwrap()).unwrap();
    std::fs::write(&agy_path, "{malformed").unwrap();

    let config = CtxConfig {
        enabled: true,
        clis: vec!["claude".into(), "codex".into(), "cursor".into()],
        ..Default::default()
    };
    let err = sync_home(home.path(), "/opt/polakapi", &config).unwrap_err();
    assert!(err.contains("could not parse"));
    assert_eq!(std::fs::read_to_string(&agy_path).unwrap(), "{malformed");

    let codex_root = read(&home.path().join(".codex/hooks.json"));
    assert_eq!(
        codex_root["hooks"]["SessionStart"][0]["hooks"][0]["command"],
        "'/opt/polakapi' ctx-hook --for codex"
    );
    let claude_root = read(&home.path().join(".claude/settings.json"));
    assert_eq!(
        claude_root["hooks"]["SessionStart"][0]["hooks"][0]["command"],
        "'/opt/polakapi' ctx-hook --for claude"
    );
    let cursor_root = read(&home.path().join(".cursor/hooks.json"));
    assert_eq!(
        cursor_root["hooks"]["sessionStart"][0]["command"],
        "'/opt/polakapi' ctx-hook --for cursor"
    );
}
