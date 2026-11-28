use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::Serialize;

use crate::terminal_summary::redact;

// Turns the process tree of a terminal into rows a person can read: what each
// process is (the agent, an MCP server it started, the launcher that only
// keeps that server alive, a command you ran) and a short name for it. Names
// are built from the program and its script or package, never from the rest of
// the command line, which is where keys and tokens end up.

const AGENT_CLIS: &[(&str, &[&str])] = &[
    ("claude", &["claude", "claude-code"]),
    ("codex", &["codex"]),
    ("cursor-agent", &["cursor-agent"]),
    ("gemini", &["gemini", "gemini-cli"]),
    ("opencode", &["opencode", "opencode-ai"]),
];
const SHELLS: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "ksh",
    "tcsh",
    "csh",
    "login",
    "pwsh",
    "powershell",
    "cmd",
];
const INTERPRETERS: &[&str] = &[
    "node", "nodejs", "bun", "deno", "ruby", "php", "perl", "tsx", "ts-node",
];
/// Package managers that stay running as the parent of what they launch.
const RUNNERS: &[&str] = &[
    "npm", "npx", "pnpm", "pnpx", "yarn", "bunx", "uv", "uvx", "pipx",
];
const RUNNER_VERBS: &[&str] = &["exec", "x", "dlx", "tool", "run", "uvx"];
/// File names that say nothing about what a script is; its folder does.
const GENERIC_SCRIPTS: &[&str] = &[
    "index", "main", "cli", "server", "app", "start", "run", "__main__",
];
const GENERIC_FOLDERS: &[&str] = &[
    "dist",
    "build",
    "lib",
    "bin",
    "src",
    "out",
    "esm",
    "cjs",
    ".bin",
    "node_modules",
];
const MAX_NAME_CHARS: usize = 48;
/// Words of a command line looked at to tell an MCP server apart.
const MCP_WORDS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProcessKind {
    /// polakapi itself.
    App,
    /// The web view that draws polakapi's window.
    WebView,
    /// An AI CLI.
    Agent,
    /// A server an agent started, with everything that server started.
    Mcp,
    /// A package runner that only stays alive as the parent of an MCP server.
    Launcher,
    /// A command an agent is running.
    AgentTool,
    Shell,
    /// A command started from a shell.
    Command,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProcessEntry {
    pub pid: u32,
    pub kind: ProcessKind,
    pub name: String,
    /// What the process belongs to: the MCP server, or the command at the top
    /// of its chain.
    pub group: Option<String>,
    pub bytes: u64,
    pub uptime_secs: u64,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Proc {
    pub parent: Option<u32>,
    pub name: String,
    pub cmd: Vec<String>,
    pub bytes: u64,
    pub start_time: u64,
}

pub(crate) type Procs = HashMap<u32, Proc>;
pub(crate) type Children = HashMap<u32, Vec<u32>>;

pub(crate) fn children_of(procs: &Procs) -> Children {
    let mut children: Children = HashMap::new();
    for (pid, proc) in procs {
        if let Some(parent) = proc.parent {
            children.entry(parent).or_default().push(*pid);
        }
    }
    for kids in children.values_mut() {
        kids.sort_unstable();
    }
    children
}

/// Every process below `root`, the root included, parents before children.
pub(crate) fn subtree(root: u32, children: &Children) -> Vec<u32> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        out.push(pid);
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().rev());
        }
    }
    out
}

#[derive(Clone)]
enum Scope {
    /// The pane's own shell, or a shell nested in it.
    Loose,
    Command(String),
    /// Directly below an agent.
    Agent,
    Mcp(String),
    AgentTool(String),
}

/// Classifies the tree of one terminal. `root_is_agent` is set when polakapi
/// started the AI CLI itself, whatever its executable happens to be called.
pub(crate) fn classify_tree(
    root: u32,
    root_is_agent: bool,
    procs: &Procs,
    children: &Children,
    now: u64,
) -> Vec<ProcessEntry> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut stack = vec![(root, Scope::Loose)];
    while let Some((pid, scope)) = stack.pop() {
        let Some(proc) = procs.get(&pid) else {
            continue;
        };
        if !seen.insert(pid) {
            continue;
        }
        let is_agent = (pid == root && root_is_agent) || agent_cli(proc).is_some();
        let (kind, group, below) = match scope {
            Scope::Mcp(group) => {
                let kind = if is_runner(proc) {
                    ProcessKind::Launcher
                } else {
                    ProcessKind::Mcp
                };
                (kind, Some(group.clone()), Scope::Mcp(group))
            }
            _ if is_agent => (ProcessKind::Agent, None, Scope::Agent),
            Scope::Loose if is_shell(proc) => (ProcessKind::Shell, None, Scope::Loose),
            Scope::Loose => {
                let group = label(proc);
                (
                    ProcessKind::Command,
                    Some(group.clone()),
                    Scope::Command(group),
                )
            }
            Scope::Command(group) => (
                ProcessKind::Command,
                Some(group.clone()),
                Scope::Command(group),
            ),
            Scope::Agent if looks_like_mcp(pid, procs, children) => {
                let group = mcp_name(pid, procs, children);
                let kind = if is_runner(proc) {
                    ProcessKind::Launcher
                } else {
                    ProcessKind::Mcp
                };
                (kind, Some(group.clone()), Scope::Mcp(group))
            }
            Scope::Agent => {
                let group = tool_name(pid, procs, children);
                (
                    ProcessKind::AgentTool,
                    Some(group.clone()),
                    Scope::AgentTool(group),
                )
            }
            Scope::AgentTool(group) => (
                ProcessKind::AgentTool,
                Some(group.clone()),
                Scope::AgentTool(group),
            ),
        };
        entries.push(ProcessEntry {
            pid,
            kind,
            name: display_name(proc, kind),
            group,
            bytes: proc.bytes,
            uptime_secs: now.saturating_sub(proc.start_time),
        });
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().rev().map(|kid| (*kid, below.clone())));
        }
    }
    entries
}

fn display_name(proc: &Proc, kind: ProcessKind) -> String {
    if kind == ProcessKind::Launcher {
        return runner_name(proc);
    }
    if kind == ProcessKind::Agent {
        if let Some(cli) = agent_cli(proc) {
            return cli.to_string();
        }
    }
    label(proc)
}

/// The command line as words. Node tools such as npm replace their process
/// title, which leaves the whole line in the first argument.
fn words(proc: &Proc) -> Vec<&str> {
    let args: Vec<&str> = proc
        .cmd
        .iter()
        .map(String::as_str)
        .filter(|arg| !arg.trim().is_empty())
        .collect();
    let Some(first) = args.first() else {
        return vec![proc.name.as_str()];
    };
    let mut title = first.split_whitespace();
    let is_title = first.contains(' ')
        && title
            .next()
            .is_some_and(|word| !word.contains(['/', '\\', ':']));
    if is_title {
        return first.split_whitespace().collect();
    }
    args
}

/// The program's file name as written, without a login shell's dash or `.exe`.
fn program_name(word: &str) -> &str {
    let base = word.rsplit(['/', '\\']).next().unwrap_or(word);
    let base = base.trim_start_matches('-');
    match base.len().checked_sub(4) {
        Some(cut) if base[cut..].eq_ignore_ascii_case(".exe") => &base[..cut],
        _ => base,
    }
}

fn program(word: &str) -> String {
    program_name(word).to_ascii_lowercase()
}

fn is_interpreter(program: &str) -> bool {
    INTERPRETERS.contains(&program) || program.starts_with("python")
}

fn is_shell(proc: &Proc) -> bool {
    SHELLS.contains(&program(words(proc)[0]).as_str())
}

/// The script an interpreter was started with: the first argument that is not
/// a flag.
fn script<'a>(args: &[&'a str]) -> Option<&'a str> {
    args.iter().find(|arg| !arg.starts_with('-')).copied()
}

/// What an interpreter is running, by name: its script, or the module after `-m`.
fn interpreter_target(args: &[&str]) -> Option<String> {
    match args.iter().position(|arg| *arg == "-m") {
        Some(flag) => args.get(flag + 1).map(|module| module.to_string()),
        None => script(args).map(script_name),
    }
}

fn script_name(path: &str) -> String {
    let path = Path::new(path);
    let stem = |part: &Path| {
        part.file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
    };
    let own = stem(path).unwrap_or_default();
    if !GENERIC_SCRIPTS.contains(&own.to_ascii_lowercase().as_str()) {
        return own;
    }
    path.ancestors()
        .skip(1)
        .filter_map(|folder| folder.file_name())
        .map(|folder| folder.to_string_lossy().into_owned())
        .find(|folder| !GENERIC_FOLDERS.contains(&folder.to_ascii_lowercase().as_str()))
        .unwrap_or(own)
}

/// Which AI CLI a process is: by its program name, or by the script a runtime
/// was started with, such as `node …/@openai/codex/bin/codex.js`.
pub(crate) fn agent_cli(proc: &Proc) -> Option<&'static str> {
    let words = words(proc);
    let program = program(words[0]);
    let named = |names: &[&str], candidate: &str| names.contains(&candidate);
    if let Some((cli, _)) = AGENT_CLIS.iter().find(|(_, names)| named(names, &program)) {
        return Some(cli);
    }
    if !is_interpreter(&program) {
        return None;
    }
    let script = Path::new(script(&words[1..])?);
    let is_code = matches!(
        script.extension().and_then(|ext| ext.to_str()),
        Some("js" | "mjs" | "cjs")
    );
    if !is_code {
        return None;
    }
    AGENT_CLIS
        .iter()
        .find(|(_, names)| {
            script
                .components()
                .filter_map(|part| part.as_os_str().to_str())
                .any(|part| {
                    let part = part.to_ascii_lowercase();
                    let part = part.split('.').next().unwrap_or(&part);
                    named(names, part)
                })
        })
        .map(|(cli, _)| *cli)
}

/// The runner behind a process: npm, uv and the like, also when node runs
/// their entry script.
fn runner(proc: &Proc) -> Option<(String, Vec<&str>)> {
    let words = words(proc);
    let program = program(words[0]);
    if RUNNERS.contains(&program.as_str()) {
        return Some((program, words[1..].to_vec()));
    }
    if !is_interpreter(&program) {
        return None;
    }
    let position = words[1..].iter().position(|word| !word.starts_with('-'))? + 1;
    let stem = Path::new(words[position])
        .file_stem()?
        .to_string_lossy()
        .to_ascii_lowercase();
    let runner = stem.strip_suffix("-cli").unwrap_or(&stem);
    RUNNERS
        .contains(&runner)
        .then(|| (runner.to_string(), words[position + 1..].to_vec()))
}

fn is_runner(proc: &Proc) -> bool {
    runner(proc).is_some()
}

/// `npm exec`, `uv tool`, `npx`: the runner and its verb, without the package.
fn runner_name(proc: &Proc) -> String {
    let Some((runner, args)) = runner(proc) else {
        return label(proc);
    };
    match args.first() {
        Some(verb) if RUNNER_VERBS.contains(verb) => format!("{runner} {verb}"),
        _ => runner,
    }
}

/// A package or path argument as a short name, without its version.
fn package_name(word: &str) -> String {
    let base = if word.starts_with(['/', '.', '~']) || word.contains('\\') {
        word.rsplit(['/', '\\']).next().unwrap_or(word)
    } else {
        word
    };
    match base.rfind('@') {
        Some(at) if at > 0 => base[..at].to_string(),
        _ => base.to_string(),
    }
}

fn is_plain_word(word: &str) -> bool {
    !word.starts_with('-')
        && word.len() <= 64
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "@._/:+-".contains(c))
}

/// A short, readable name for a process.
pub(crate) fn label(proc: &Proc) -> String {
    let words = words(proc);
    let program = program(words[0]);
    let text = if is_interpreter(&program) {
        interpreter_target(&words[1..]).unwrap_or(program)
    } else if RUNNERS.contains(&program.as_str()) {
        // The words right after the runner say what it runs; anything past the
        // next flag may be that flag's value.
        let args = words[1..]
            .iter()
            .skip_while(|word| word.starts_with('-'))
            .take_while(|word| is_plain_word(word))
            .take(2)
            .map(|word| package_name(word));
        std::iter::once(program)
            .chain(args)
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        program_name(words[0]).to_string()
    };
    clean(&text)
}

fn clean(text: &str) -> String {
    let text = redact(text.trim());
    let mut out: String = text.chars().take(MAX_NAME_CHARS).collect();
    if text.chars().count() > MAX_NAME_CHARS {
        out.push('…');
    }
    if out.is_empty() {
        "process".to_string()
    } else {
        out
    }
}

/// Whether a word names an MCP server: `n8n-mcp`, `gimp_mcp_server.py`,
/// `@modelcontextprotocol/server-x`. A bare `mcp` is a subcommand, not a name.
fn names_mcp(word: &str) -> bool {
    let word = word.to_ascii_lowercase();
    if word.contains("modelcontextprotocol") {
        return true;
    }
    word != "mcp"
        && word
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|part| {
                part == "mcp"
                    || (part.len() > 3 && (part.starts_with("mcp") || part.ends_with("mcp")))
            })
}

fn mentions_mcp(proc: &Proc) -> bool {
    // An argument with spaces is a script handed to a shell (`-c "claude mcp
    // list"`), unless it is a path, which may well contain them.
    let is_name = |word: &str| !word.contains(' ') || word.starts_with(['/', '~', '.']);
    names_mcp(&proc.name)
        || words(proc)
            .iter()
            .take(MCP_WORDS)
            .any(|word| is_name(word) && names_mcp(word))
}

fn looks_like_mcp(root: u32, procs: &Procs, children: &Children) -> bool {
    subtree(root, children)
        .iter()
        .filter_map(|pid| procs.get(pid))
        .any(mentions_mcp)
}

/// The server's own name: the first process below the launchers, or the
/// package a launcher was asked for while it is still starting.
fn mcp_name(root: u32, procs: &Procs, children: &Children) -> String {
    let members: Vec<&Proc> = subtree(root, children)
        .iter()
        .filter_map(|pid| procs.get(pid))
        .collect();
    if let Some(server) = members
        .iter()
        .find(|proc| !is_runner(proc) && !is_shell(proc))
    {
        return label(server);
    }
    members
        .iter()
        .filter_map(|proc| runner(proc))
        .find_map(|(_, args)| {
            args.iter()
                .find(|word| is_plain_word(word) && !RUNNER_VERBS.contains(word))
                .map(|word| clean(&package_name(word)))
        })
        .unwrap_or_else(|| "MCP server".to_string())
}

/// What an agent is running: the command behind the shell it was started through.
fn tool_name(root: u32, procs: &Procs, children: &Children) -> String {
    let members: Vec<&Proc> = subtree(root, children)
        .iter()
        .filter_map(|pid| procs.get(pid))
        .collect();
    members
        .iter()
        .find(|proc| !is_shell(proc))
        .or(members.first())
        .map(|proc| label(proc))
        .unwrap_or_else(|| "command".to_string())
}

#[cfg(test)]
mod tests;
