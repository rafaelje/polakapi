use super::*;

fn proc(parent: Option<u32>, name: &str, cmd: &[&str], mb: u64) -> Proc {
    Proc {
        parent,
        name: name.to_string(),
        cmd: cmd.iter().map(|arg| arg.to_string()).collect(),
        bytes: mb * 1024 * 1024,
        start_time: 100,
    }
}

fn classify(procs: Vec<(u32, Proc)>, root: u32, root_is_agent: bool) -> Vec<ProcessEntry> {
    let procs: Procs = procs.into_iter().collect();
    let children = children_of(&procs);
    classify_tree(root, root_is_agent, &procs, &children, 160)
}

fn row(entries: &[ProcessEntry], pid: u32) -> (ProcessKind, &str, Option<&str>) {
    let entry = entries.iter().find(|entry| entry.pid == pid).unwrap();
    (entry.kind, entry.name.as_str(), entry.group.as_deref())
}

#[test]
fn an_agent_pane_separates_servers_launchers_and_tools() {
    let entries = classify(
        vec![
            (1, proc(None, "2.1.332", &["claude"], 190)),
            // npm replaced its process title: the whole line is one argument.
            (
                2,
                proc(
                    Some(1),
                    "node",
                    &["npm exec chrome-devtools-mcp@latest --isolated"],
                    53,
                ),
            ),
            (3, proc(Some(2), "node", &["chrome-devtools-mcp"], 77)),
            (
                4,
                proc(
                    Some(3),
                    "Google Chrome",
                    &["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
                    101,
                ),
            ),
            (
                5,
                proc(
                    Some(1),
                    "uv",
                    &["/Users/me/.local/bin/uv", "tool", "uvx", "mcp-outline"],
                    18,
                ),
            ),
            (
                6,
                proc(
                    Some(5),
                    "python3.12",
                    &[
                        "/Users/me/.cache/uv/archive-v0/abc/bin/python",
                        "/Users/me/.cache/uv/archive-v0/abc/bin/mcp-outline",
                    ],
                    64,
                ),
            ),
            (
                7,
                proc(
                    Some(1),
                    "node",
                    &[
                        "node",
                        "/Users/me/Library/Application Support/twenty-mcp-server/dist/index.js",
                    ],
                    36,
                ),
            ),
            (
                8,
                proc(Some(1), "bash", &["/bin/bash", "-c", "cargo test"], 2),
            ),
            (9, proc(Some(8), "cargo", &["cargo", "test"], 40)),
        ],
        1,
        true,
    );

    assert_eq!(row(&entries, 1), (ProcessKind::Agent, "claude", None));
    assert_eq!(
        row(&entries, 2),
        (
            ProcessKind::Launcher,
            "npm exec",
            Some("chrome-devtools-mcp")
        )
    );
    assert_eq!(
        row(&entries, 3),
        (
            ProcessKind::Mcp,
            "chrome-devtools-mcp",
            Some("chrome-devtools-mcp")
        )
    );
    // Whatever a server starts counts towards that server.
    assert_eq!(
        row(&entries, 4),
        (
            ProcessKind::Mcp,
            "Google Chrome",
            Some("chrome-devtools-mcp")
        )
    );
    assert_eq!(
        row(&entries, 5),
        (ProcessKind::Launcher, "uv tool", Some("mcp-outline"))
    );
    assert_eq!(
        row(&entries, 6),
        (ProcessKind::Mcp, "mcp-outline", Some("mcp-outline"))
    );
    assert_eq!(
        row(&entries, 7),
        (
            ProcessKind::Mcp,
            "twenty-mcp-server",
            Some("twenty-mcp-server")
        )
    );
    assert_eq!(
        row(&entries, 8),
        (ProcessKind::AgentTool, "bash", Some("cargo"))
    );
    assert_eq!(
        row(&entries, 9),
        (ProcessKind::AgentTool, "cargo", Some("cargo"))
    );
    assert_eq!(entries[0].uptime_secs, 60);
    assert_eq!(entries.len(), 9);
}

#[test]
fn a_shell_pane_groups_each_command_and_finds_an_agent_started_by_hand() {
    let entries = classify(
        vec![
            (1, proc(None, "zsh", &["-zsh"], 3)),
            (2, proc(Some(1), "pnpm", &["pnpm", "tauri", "dev"], 90)),
            (
                3,
                proc(
                    Some(2),
                    "node",
                    &["node", "scripts/tauri-dev.mjs", "dev"],
                    13,
                ),
            ),
            (4, proc(Some(1), "zsh", &["zsh"], 2)),
            (
                5,
                proc(
                    Some(4),
                    "node",
                    &["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"],
                    120,
                ),
            ),
            (
                6,
                proc(
                    Some(5),
                    "node",
                    &["npx", "-y", "@scope/files-mcp@1.2.0"],
                    50,
                ),
            ),
        ],
        1,
        false,
    );

    assert_eq!(row(&entries, 1), (ProcessKind::Shell, "zsh", None));
    assert_eq!(
        row(&entries, 2),
        (
            ProcessKind::Command,
            "pnpm tauri dev",
            Some("pnpm tauri dev")
        )
    );
    assert_eq!(
        row(&entries, 3),
        (ProcessKind::Command, "tauri-dev", Some("pnpm tauri dev"))
    );
    assert_eq!(row(&entries, 4), (ProcessKind::Shell, "zsh", None));
    assert_eq!(row(&entries, 5), (ProcessKind::Agent, "codex", None));
    // Still starting: only the launcher exists, so its package names the server.
    assert_eq!(
        row(&entries, 6),
        (ProcessKind::Launcher, "npx", Some("@scope/files-mcp"))
    );
}

#[test]
fn names_come_from_the_program_and_script_never_from_other_arguments() {
    let name = |cmd: &[&str]| label(&proc(None, "x", cmd, 1));
    assert_eq!(
        name(&[
            "node",
            "/srv/app/dist/index.js",
            "--api-key=sk-live-1234567890abcdef"
        ]),
        "app"
    );
    assert_eq!(
        name(&["npx", "-y", "resend-mcp", "--key", "re_123", "TOKEN=abc"]),
        "npx resend-mcp"
    );
    assert_eq!(
        name(&["python3", "-m", "http.server", "8000"]),
        "http.server"
    );
    assert_eq!(
        name(&[
            "/opt/homebrew/bin/node",
            "/repo/node_modules/vite/bin/vite.js"
        ]),
        "vite"
    );
    assert_eq!(name(&["/usr/bin/php", "artisan", "serve"]), "artisan");
    assert_eq!(name(&["C:\\Tools\\codex.exe", "--yolo"]), "codex");
    assert_eq!(name(&[]), "x");
}

#[test]
fn recognizes_each_agent_cli_however_it_was_installed() {
    let cli = |name: &str, cmd: &[&str]| agent_cli(&proc(None, name, cmd, 1));
    assert_eq!(cli("2.1.332", &["claude", "--continue"]), Some("claude"));
    assert_eq!(
        cli(
            "node",
            &["node", "/lib/node_modules/@anthropic-ai/claude-code/cli.js"]
        ),
        Some("claude")
    );
    assert_eq!(
        cli(
            "node",
            &["node", "/lib/node_modules/@google/gemini-cli/dist/index.js"]
        ),
        Some("gemini")
    );
    assert_eq!(cli("cursor-agent", &["cursor-agent"]), Some("cursor-agent"));
    assert_eq!(cli("node", &["node", "/repo/codex/notes.txt"]), None);
    assert_eq!(cli("vim", &["vim", "claude.md"]), None);
}

#[test]
fn a_command_that_only_mentions_mcp_is_not_taken_for_a_server() {
    let entries = classify(
        vec![
            (1, proc(None, "claude", &["claude"], 190)),
            (
                2,
                proc(Some(1), "zsh", &["/bin/zsh", "-c", "claude mcp list"], 2),
            ),
            (3, proc(Some(2), "claude", &["claude", "mcp", "list"], 150)),
            (
                4,
                proc(Some(1), "fastmcp", &["fastmcp", "run", "server.py"], 60),
            ),
        ],
        1,
        true,
    );
    assert_eq!(
        row(&entries, 2),
        (ProcessKind::AgentTool, "zsh", Some("claude"))
    );
    assert_eq!(row(&entries, 3), (ProcessKind::Agent, "claude", None));
    assert_eq!(
        row(&entries, 4),
        (ProcessKind::Mcp, "fastmcp", Some("fastmcp"))
    );
}

#[test]
fn survives_parent_cycles_and_missing_processes() {
    let entries = classify(
        vec![
            (1, proc(Some(2), "zsh", &["zsh"], 1)),
            (2, proc(Some(1), "vim", &["vim"], 1)),
        ],
        1,
        false,
    );
    assert_eq!(entries.len(), 2);
    assert!(classify(vec![], 7, false).is_empty());
}
