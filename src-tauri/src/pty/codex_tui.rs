use std::path::PathBuf;

use crate::platform_command;

const OVERRIDES: [(&str, &str); 2] = [
    (
        "terminal_title",
        r#"tui.terminal_title=["session-id","model","reasoning"]"#,
    ),
    (
        "status_line",
        r#"tui.status_line=["model-with-reasoning","permissions","current-dir","context-remaining"]"#,
    ),
];

pub(super) fn launch_args(args: Vec<String>) -> Vec<String> {
    let config = std::env::var_os("CODEX_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| platform_command::user_home_dir().map(|dir| dir.join(".codex")))
        .and_then(|dir| std::fs::read_to_string(dir.join("config.toml")).ok())
        .unwrap_or_default();
    with_overrides(&config, args)
}

fn with_overrides(config: &str, args: Vec<String>) -> Vec<String> {
    let mut launch = Vec::new();
    for (key, value) in OVERRIDES {
        if !config_sets(config, key) && !args_set(&args, key) {
            launch.extend(["-c".to_string(), value.to_string()]);
        }
    }
    launch.extend(args);
    launch
}

fn args_set(args: &[String], key: &str) -> bool {
    let name = format!("tui.{key}");
    let mut tokens = args.iter().map(String::as_str);
    while let Some(token) = tokens.next() {
        let value = match token {
            "--" => return false,
            "-c" | "--config" => tokens.next(),
            _ => token.strip_prefix("--config="),
        };
        if value
            .and_then(|value| value.split_once('='))
            .is_some_and(|(k, _)| k.trim() == name)
        {
            return true;
        }
    }
    false
}

fn config_sets(config: &str, key: &str) -> bool {
    let mut section = String::new();
    for line in config.lines().map(str::trim) {
        if let Some(header) = line.strip_prefix('[') {
            section = header
                .trim_start_matches('[')
                .split(']')
                .next()
                .unwrap_or_default()
                .replace([' ', '"'], "");
            continue;
        }
        let Some((name, value)) = line.split_once('=') else {
            continue;
        };
        let name = name.trim().trim_matches('"');
        let set = match section.as_str() {
            "" => name == format!("tui.{key}") || (name == "tui" && value.contains(key)),
            "tui" => name == key,
            _ => false,
        };
        if set {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn adds_both_overrides_when_the_user_sets_neither() {
        let config = "model = \"gpt-5\"\n[tui]\nscreen_reader_detection_done = true\n";
        let launch = with_overrides(config, args(&["resume", "--last"]));
        assert_eq!(launch.len(), 6);
        assert!(launch[1].starts_with("tui.terminal_title="));
        assert!(launch[3].starts_with("tui.status_line="));
        assert_eq!(&launch[4..], ["resume", "--last"]);
    }

    #[test]
    fn keeps_keys_the_user_already_configures() {
        for config in [
            "[tui]\nstatus_line = [\"model\"]\n",
            "tui.status_line = [\"model\"]\n",
            "tui = { status_line = [\"model\"] }\n",
        ] {
            let launch = with_overrides(config, vec![]);
            assert_eq!(launch.len(), 2, "{config}");
            assert!(launch[1].starts_with("tui.terminal_title="));
        }
        let nested = "[tui.model_availability_nux]\nstatus_line = 1\n";
        assert_eq!(with_overrides(nested, vec![]).len(), 4);
    }

    #[test]
    fn keeps_keys_set_in_the_launch_args() {
        let launch = with_overrides(
            "",
            args(&["--config=tui.terminal_title=[]", "-c", "tui.status_line=[]"]),
        );
        assert_eq!(
            launch,
            args(&["--config=tui.terminal_title=[]", "-c", "tui.status_line=[]"])
        );
    }
}
