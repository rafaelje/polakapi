use super::PtyStore;

/// A live pane and the process at the root of its tree.
pub struct SessionRoot {
    pub pty_id: String,
    pub pid: u32,
    /// The AI CLI the pane runs; `None` for a shell.
    pub cli: Option<String>,
    pub cwd: Option<String>,
}

impl PtyStore {
    pub fn session_roots(&self) -> Vec<SessionRoot> {
        self.sessions
            .lock()
            .iter()
            .filter_map(|(id, session)| {
                Some(SessionRoot {
                    pty_id: id.clone(),
                    pid: session.child.lock().process_id()?,
                    cli: session.cli.clone(),
                    cwd: session.cwd.clone(),
                })
            })
            .collect()
    }
}
