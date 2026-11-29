use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use super::classify::{
    children_of, classify_tree, label, subtree, Children, Proc, ProcessEntry, ProcessKind, Procs,
};
use super::footprint::{process_bytes, MEASURE};
use crate::pty::SessionRoot;

// Everything polakapi is responsible for, process by process: the app with its
// web view, and the whole tree behind each terminal.

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryReport {
    /// What `bytes` means on this platform, see `footprint`.
    pub measure: &'static str,
    pub system: SystemMemory,
    pub app: Vec<ProcessEntry>,
    pub terminals: Vec<TerminalMemory>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMemory {
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub swap_used_bytes: u64,
    pub swap_total_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalMemory {
    pub pty_id: String,
    /// The AI CLI polakapi started in the pane; `None` for a shell.
    pub cli: Option<String>,
    pub cwd: Option<String>,
    pub processes: Vec<ProcessEntry>,
}

pub(super) fn collect(sessions: &[SessionRoot]) -> MemoryReport {
    let mut sys = System::new();
    sys.refresh_memory();
    // The shape of the tree first, for every process; command lines and memory
    // are then read only for the processes that end up in the report.
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let mut procs: Procs = sys
        .processes()
        .iter()
        // Linux lists threads as processes.
        .filter(|(_, process)| process.thread_kind().is_none())
        .map(|(pid, process)| {
            let proc = Proc {
                parent: process.parent().map(|parent| parent.as_u32()),
                name: process.name().to_string_lossy().into_owned(),
                start_time: process.start_time(),
                ..Default::default()
            };
            (pid.as_u32(), proc)
        })
        .collect();
    let children = children_of(&procs);

    let own = std::process::id();
    let mut in_terminals: HashSet<u32> = HashSet::new();
    for session in sessions {
        in_terminals.extend(subtree(session.pid, &children));
    }
    let app_pids = app_processes(own, &procs, &children, &in_terminals);

    let shown: Vec<Pid> = in_terminals
        .iter()
        .chain(&app_pids)
        .map(|pid| Pid::from_u32(*pid))
        .collect();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&shown),
        false,
        ProcessRefreshKind::nothing()
            .with_memory()
            .with_cmd(UpdateKind::Always),
    );
    for pid in &shown {
        let (Some(proc), Some(process)) = (procs.get_mut(&pid.as_u32()), sys.process(*pid)) else {
            continue;
        };
        proc.cmd = process
            .cmd()
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        proc.bytes = process_bytes(pid.as_u32(), process.memory());
    }

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    MemoryReport {
        measure: MEASURE,
        system: SystemMemory {
            total_bytes: sys.total_memory(),
            available_bytes: sys.available_memory(),
            swap_used_bytes: sys.used_swap(),
            swap_total_bytes: sys.total_swap(),
        },
        app: app_entries(own, &app_pids, &procs, now),
        terminals: sessions
            .iter()
            .map(|session| TerminalMemory {
                pty_id: session.pty_id.clone(),
                cli: session.cli.clone(),
                cwd: session.cwd.clone(),
                processes: classify_tree(
                    session.pid,
                    session.cli.is_some(),
                    &procs,
                    &children,
                    now,
                ),
            })
            .collect(),
    }
}

/// polakapi's own processes: itself, whatever it started outside a terminal,
/// and the web view's helpers.
fn app_processes(
    own: u32,
    procs: &Procs,
    children: &Children,
    in_terminals: &HashSet<u32>,
) -> Vec<u32> {
    let mut pids: Vec<u32> = subtree(own, children)
        .into_iter()
        .filter(|pid| !in_terminals.contains(pid))
        .collect();
    pids.extend(detached_web_view(own, procs));
    pids
}

/// On macOS the web view's helpers are started by launchd, not by the app, so
/// they are found through the process the system holds responsible for them.
#[cfg(target_os = "macos")]
fn detached_web_view(own: u32, procs: &Procs) -> Vec<u32> {
    use super::footprint::responsible_pid;

    let Some(owner) = responsible_pid(own) else {
        return Vec::new();
    };
    let started = procs.get(&own).map_or(0, |proc| proc.start_time);
    procs
        .iter()
        .filter(|(_, proc)| web_view_part(&proc.name).is_some() && proc.start_time >= started)
        .filter(|(pid, _)| responsible_pid(**pid) == Some(owner))
        .map(|(pid, _)| *pid)
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn detached_web_view(_own: u32, _procs: &Procs) -> Vec<u32> {
    Vec::new()
}

/// Which part of the web view a process is, by the name each platform gives it.
fn web_view_part(name: &str) -> Option<&'static str> {
    let name = name.to_ascii_lowercase();
    if name.contains("webkit") {
        return Some(if name.contains("gpu") {
            "Web view · graphics"
        } else if name.contains("network") {
            "Web view · network"
        } else {
            "Web view · content"
        });
    }
    name.contains("msedgewebview2").then_some("Web view")
}

fn app_entries(own: u32, pids: &[u32], procs: &Procs, now: u64) -> Vec<ProcessEntry> {
    let mut entries: Vec<ProcessEntry> = pids
        .iter()
        .filter_map(|pid| Some((*pid, procs.get(pid)?)))
        .map(|(pid, proc)| {
            let (kind, name) = match web_view_part(&proc.name) {
                _ if pid == own => (ProcessKind::App, "polakapi".to_string()),
                Some(part) => (ProcessKind::WebView, part.to_string()),
                None => (ProcessKind::App, label(proc)),
            };
            ProcessEntry {
                pid,
                kind,
                name,
                group: None,
                bytes: proc.bytes,
                uptime_secs: now.saturating_sub(proc.start_time),
            }
        })
        .collect();
    entries.sort_by_key(|entry| (entry.pid != own, std::cmp::Reverse(entry.bytes)));
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_web_view_parts_of_each_platform() {
        assert_eq!(
            web_view_part("com.apple.WebKit.WebContent"),
            Some("Web view · content")
        );
        assert_eq!(
            web_view_part("com.apple.WebKit.GPU"),
            Some("Web view · graphics")
        );
        assert_eq!(
            web_view_part("WebKitNetworkProcess"),
            Some("Web view · network")
        );
        assert_eq!(web_view_part("msedgewebview2.exe"), Some("Web view"));
        assert_eq!(web_view_part("zsh"), None);
    }

    #[cfg(unix)]
    #[test]
    fn reports_this_process_and_the_tree_of_a_terminal() {
        let mut shell = std::process::Command::new("sh")
            .args(["-c", "sleep 30 & wait"])
            .spawn()
            .unwrap();
        // Let the shell start its child before the tree is read.
        std::thread::sleep(std::time::Duration::from_millis(300));
        let report = collect(&[SessionRoot {
            pty_id: "pane".into(),
            pid: shell.id(),
            cli: None,
            cwd: Some("/tmp".into()),
        }]);
        let _ = std::process::Command::new("pkill")
            .args(["-P", &shell.id().to_string()])
            .status();
        let _ = shell.kill();
        let _ = shell.wait();

        assert!(report.system.total_bytes > 0);
        let own = &report.app[0];
        assert_eq!((own.pid, own.kind), (std::process::id(), ProcessKind::App));
        assert!(own.bytes > 0);
        // The test's own children are not part of the app.
        assert!(report.app.iter().all(|entry| entry.pid != shell.id()));

        let terminal = &report.terminals[0];
        assert_eq!(terminal.pty_id, "pane");
        let kinds: Vec<(ProcessKind, &str)> = terminal
            .processes
            .iter()
            .map(|entry| (entry.kind, entry.name.as_str()))
            .collect();
        assert_eq!(
            kinds,
            [(ProcessKind::Shell, "sh"), (ProcessKind::Command, "sleep")]
        );
        assert!(terminal.processes.iter().all(|entry| entry.bytes > 0));
    }
}
