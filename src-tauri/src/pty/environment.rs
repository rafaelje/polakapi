use super::codex_tui;
use crate::platform_command;
use portable_pty::CommandBuilder;

/// Markers a running Claude Code session sets for its own children. When
/// polakapi itself was started from inside Claude Code they would leak into
/// every terminal, and a `claude` started there would treat itself as a child
/// session: no transcript saved, wrong session id. Settings such as
/// CLAUDE_CONFIG_DIR are user configuration and stay.
const CLAUDE_SESSION_MARKERS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
];

pub(super) fn terminal_command(
    program: &platform_command::ResolvedProgram,
    cli: Option<&str>,
    mut args: Vec<String>,
    code_mode: bool,
) -> Result<(CommandBuilder, Vec<String>), String> {
    if cli == Some("codex") {
        if code_mode {
            args.splice(
                0..0,
                [
                    "-c".to_owned(),
                    "features.code_mode.enabled=true".to_owned(),
                ],
            );
        }
        args = codex_tui::launch_args(args);
    }
    let mut cmd = platform_command::portable_command(program, &args, cli.is_some())?;
    if code_mode && cli == Some("claude") {
        cmd.env("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE", "1");
    }
    Ok((cmd, args))
}

pub(super) fn configure_terminal_environment(cmd: &mut CommandBuilder) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env_remove("NO_COLOR");
    for marker in CLAUDE_SESSION_MARKERS {
        cmd.env_remove(marker);
    }

    #[cfg(unix)]
    if cmd.get_env("LANG").is_none_or(|value| value.is_empty()) {
        #[cfg(target_os = "macos")]
        cmd.env("LANG", "en_US.UTF-8");
        #[cfg(not(target_os = "macos"))]
        cmd.env("LANG", "C.UTF-8");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn code_mode_configures_only_the_selected_agent_process() {
        let program = platform_command::resolve_program(std::env::current_exe().unwrap()).unwrap();
        let key = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE";
        let (default_claude, _) =
            terminal_command(&program, Some("claude"), vec![], false).unwrap();
        let (claude, args) =
            terminal_command(&program, Some("claude"), vec!["--continue".into()], true).unwrap();
        assert_eq!(claude.get_env(key), Some(OsStr::new("1")));
        assert_eq!(args, ["--continue"]);
        let (codex, args) = terminal_command(
            &program,
            Some("codex"),
            vec!["resume".into(), "--last".into()],
            true,
        )
        .unwrap();
        assert!(args.ends_with(&[
            "-c".into(),
            "features.code_mode.enabled=true".into(),
            "resume".into(),
            "--last".into()
        ]));
        assert_eq!(codex.get_env(key), default_claude.get_env(key));
        let (_, args) = terminal_command(&program, Some("codex"), vec![], false).unwrap();
        assert!(!args.iter().any(|arg| arg.starts_with("features.code_mode")));
        let (shell, args) = terminal_command(&program, None, vec![], true).unwrap();
        assert_eq!(shell.get_env(key), default_claude.get_env(key));
        assert!(args.is_empty());
    }

    #[test]
    fn terminals_do_not_inherit_a_parent_claude_session() {
        let mut cmd = CommandBuilder::new("zsh");
        cmd.env("CLAUDE_CODE_CHILD_SESSION", "1");
        cmd.env("CLAUDECODE", "1");
        cmd.env("CLAUDE_CODE_SESSION_ID", "parent");
        cmd.env("CLAUDE_CONFIG_DIR", "/custom/claude");

        configure_terminal_environment(&mut cmd);

        assert_eq!(cmd.get_env("CLAUDE_CODE_CHILD_SESSION"), None);
        assert_eq!(cmd.get_env("CLAUDECODE"), None);
        assert_eq!(cmd.get_env("CLAUDE_CODE_SESSION_ID"), None);
        assert_eq!(
            cmd.get_env("CLAUDE_CONFIG_DIR"),
            Some(OsStr::new("/custom/claude"))
        );
    }

    #[test]
    fn terminal_environment_enables_color_output() {
        let mut cmd = CommandBuilder::new("zsh");
        cmd.env("NO_COLOR", "1");

        configure_terminal_environment(&mut cmd);

        assert_eq!(cmd.get_env("TERM"), Some(OsStr::new("xterm-256color")));
        assert_eq!(cmd.get_env("COLORTERM"), Some(OsStr::new("truecolor")));
        assert_eq!(cmd.get_env("NO_COLOR"), None);
    }

    #[cfg(unix)]
    #[test]
    fn missing_or_empty_lang_gets_a_utf8_default() {
        for lang in [None, Some("")] {
            let mut cmd = CommandBuilder::new("sh");
            cmd.env_clear();
            if let Some(lang) = lang {
                cmd.env("LANG", lang);
            }

            configure_terminal_environment(&mut cmd);

            #[cfg(target_os = "macos")]
            assert_eq!(cmd.get_env("LANG"), Some(OsStr::new("en_US.UTF-8")));
            #[cfg(not(target_os = "macos"))]
            assert_eq!(cmd.get_env("LANG"), Some(OsStr::new("C.UTF-8")));
            assert_eq!(cmd.get_env("LC_ALL"), None);
            assert_eq!(cmd.get_env("LC_CTYPE"), None);
        }
    }

    #[test]
    fn explicit_locale_preferences_are_preserved() {
        for lang in [None, Some("fr_FR.UTF-8"), Some("C"), Some("POSIX")] {
            let mut cmd = CommandBuilder::new("sh");
            cmd.env_clear();
            if let Some(lang) = lang {
                cmd.env("LANG", lang);
            }
            cmd.env("LC_ALL", "de_DE.UTF-8");
            cmd.env("LC_CTYPE", "UTF-8");
            cmd.env("LC_TIME", "en_GB.UTF-8");

            configure_terminal_environment(&mut cmd);

            if let Some(lang) = lang {
                assert_eq!(cmd.get_env("LANG"), Some(OsStr::new(lang)));
            }
            assert_eq!(cmd.get_env("LC_ALL"), Some(OsStr::new("de_DE.UTF-8")));
            assert_eq!(cmd.get_env("LC_CTYPE"), Some(OsStr::new("UTF-8")));
            assert_eq!(cmd.get_env("LC_TIME"), Some(OsStr::new("en_GB.UTF-8")));
        }
    }

    #[cfg(unix)]
    #[test]
    fn pty_child_uses_utf8_without_an_inherited_locale() {
        use portable_pty::{NativePtySystem, PtySize, PtySystem};
        use std::io::Read;

        let pair = NativePtySystem::default()
            .openpty(PtySize::default())
            .unwrap();
        let mut cmd = CommandBuilder::new("locale");
        cmd.arg("charmap");
        cmd.env_clear();
        if let Some(path) = std::env::var_os("PATH") {
            cmd.env("PATH", path);
        }
        configure_terminal_environment(&mut cmd);

        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut output = String::new();
        if let Err(error) = reader.read_to_string(&mut output) {
            assert_eq!(error.raw_os_error(), Some(libc::EIO));
        }

        assert!(child.wait().unwrap().success());
        assert_eq!(output.trim(), "UTF-8");
    }

    #[cfg(windows)]
    #[test]
    fn windows_does_not_add_a_posix_locale() {
        let mut cmd = CommandBuilder::new("cmd.exe");
        cmd.env_clear();

        configure_terminal_environment(&mut cmd);

        assert_eq!(cmd.get_env("LANG"), None);
    }
}
