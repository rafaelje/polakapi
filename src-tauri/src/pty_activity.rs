use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::State;

use crate::pty::PtyStore;

const ALLOWED_AI_CLI_BASENAMES: &[&str] = &[
    "claude",
    "codex",
    "opencode",
    "cursor-agent",
    "gemini",
    "agy",
];

/// Keep capture attribution and the live agent-pane inventory on the same allowlist.
pub(crate) fn ai_cli_basename(command: &str) -> Option<String> {
    if command.contains('\0') {
        return None;
    }
    let basename = Path::new(command)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(command)
        .to_ascii_lowercase();
    ALLOWED_AI_CLI_BASENAMES
        .contains(&basename.as_str())
        .then_some(basename)
}

/// A live pane running an AI CLI. Enough for the /context window to locate the
/// pane's transcript without reaching into the main window's state.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPane {
    pub pty_id: String,
    pub cli: String,
    pub cwd: Option<String>,
}

// Answers "is anything actually running inside this pane?" so closing a batch
// of terminals can warn about the ones doing work.
//
// A pane's root process is whatever polakapi spawned — a shell, or the AI CLI
// itself. An idle shell sits at its prompt with no children, so the presence of
// any descendant is the signal that something is running in there.

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningPane {
    pub pty_id: String,
    /// Name of the process found running inside the pane.
    pub command: String,
}

#[tauri::command(async)]
pub fn pty_running_commands(store: State<'_, Arc<PtyStore>>) -> Result<Vec<RunningPane>, String> {
    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::All, true);

    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut names: HashMap<u32, String> = HashMap::new();
    for (pid, process) in sys.processes() {
        // Linux lists threads as processes; they are not separate work.
        if process.thread_kind().is_some() {
            continue;
        }
        names.insert(pid.as_u32(), process.name().to_string_lossy().into_owned());
        if let Some(parent) = process.parent() {
            children
                .entry(parent.as_u32())
                .or_default()
                .push(pid.as_u32());
        }
    }

    let mut out = Vec::new();
    for (pty_id, root) in store.session_pids() {
        if let Some(command) = first_descendant(root, &children, &names) {
            out.push(RunningPane { pty_id, command });
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneCwd {
    pub pty_id: String,
    /// The working directory of the pane's root process (its shell), which
    /// follows every `cd`, unlike the directory the pane was opened in.
    pub cwd: String,
}

#[tauri::command(async)]
pub fn pty_cwds(store: State<'_, Arc<PtyStore>>) -> Vec<PaneCwd> {
    let roots = store.session_pids();
    let cwds = process_cwds(&roots.iter().map(|(_, pid)| *pid).collect::<Vec<_>>());
    roots
        .into_iter()
        .filter_map(|(pty_id, pid)| {
            Some(PaneCwd {
                pty_id,
                cwd: cwds.get(&pid)?.clone(),
            })
        })
        .collect()
}

fn process_cwds(pids: &[u32]) -> HashMap<u32, String> {
    let wanted: Vec<Pid> = pids.iter().copied().map(Pid::from_u32).collect();
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&wanted),
        true,
        ProcessRefreshKind::nothing().with_cwd(UpdateKind::Always),
    );
    pids.iter()
        .filter_map(|pid| {
            let cwd = sys.process(Pid::from_u32(*pid))?.cwd()?;
            Some((*pid, cwd.to_string_lossy().into_owned()))
        })
        .collect()
}

/// Breadth-first so the name reported is the closest thing to what the user
/// started, not a deeply nested helper. Tolerates the parent cycles that pid
/// reuse can produce.
fn first_descendant(
    root: u32,
    children: &HashMap<u32, Vec<u32>>,
    names: &HashMap<u32, String>,
) -> Option<String> {
    let mut seen: HashSet<u32> = HashSet::from([root]);
    let mut queue: Vec<u32> = children.get(&root).cloned().unwrap_or_default();
    let mut index = 0;
    while index < queue.len() {
        let pid = queue[index];
        index += 1;
        if !seen.insert(pid) {
            continue;
        }
        if let Some(name) = names.get(&pid) {
            return Some(name.clone());
        }
        if let Some(kids) = children.get(&pid) {
            queue.extend(kids.iter().copied());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn maps(
        tree: &[(u32, &[u32])],
        named: &[(u32, &str)],
    ) -> (HashMap<u32, Vec<u32>>, HashMap<u32, String>) {
        let children = tree
            .iter()
            .map(|(parent, kids)| (*parent, kids.to_vec()))
            .collect();
        let names = named
            .iter()
            .map(|(pid, name)| (*pid, (*name).to_string()))
            .collect();
        (children, names)
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn reads_the_working_directory_of_a_live_process() {
        let dir = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new("sleep")
            .arg("5")
            .current_dir(dir.path())
            .spawn()
            .unwrap();
        let cwds = process_cwds(&[child.id()]);
        let _ = child.kill();
        let _ = child.wait();
        let expected = dir.path().canonicalize().unwrap();
        assert_eq!(
            std::path::Path::new(&cwds[&child.id()])
                .canonicalize()
                .unwrap(),
            expected
        );
    }

    #[test]
    fn an_idle_shell_reports_nothing() {
        let (children, names) = maps(&[], &[(1, "bash")]);
        assert_eq!(first_descendant(1, &children, &names), None);
    }

    #[test]
    fn reports_the_command_running_inside() {
        let (children, names) = maps(&[(1, &[2])], &[(1, "bash"), (2, "npm")]);
        assert_eq!(
            first_descendant(1, &children, &names).as_deref(),
            Some("npm")
        );
    }

    #[test]
    fn prefers_the_shallowest_descendant() {
        let (children, names) = maps(
            &[(1, &[2]), (2, &[3])],
            &[(1, "bash"), (2, "npm"), (3, "node")],
        );
        assert_eq!(
            first_descendant(1, &children, &names).as_deref(),
            Some("npm")
        );
    }

    #[test]
    fn survives_cycles_from_pid_reuse() {
        let (children, names) = maps(&[(1, &[2]), (2, &[1])], &[(1, "bash"), (2, "npm")]);
        assert_eq!(
            first_descendant(1, &children, &names).as_deref(),
            Some("npm")
        );
    }
}
