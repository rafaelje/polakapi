import { confirmModal, promptModal } from "../shared/ui/modal";
import { showToast } from "../shared/ui/toast";
import { ptyWrite } from "../modules/terminal/pty-client";
import { buildLayoutTemplate } from "../modules/terminal/layout-templates";
import { wireActivationShortcuts } from "../modules/workspaces/activation-shortcuts";
import { openLayoutTemplateMenu } from "../modules/terminal/layout-template-menu";
import { attachTerminalDrop, type TerminalDropHandle } from "../modules/terminal/terminal-drop";
import {
  busyMessage,
  busyPanes,
  closeAllPanes,
  fetchRunningPanes,
  reloadAllPanes,
} from "../modules/terminal/terminal-batch";
import { openInEditor, openInShell, revealFolder } from "../modules/workspaces/open-external";
import { preferredEditor } from "../modules/settings/editor-preferences";
import { clearProjectContextData } from "../modules/context-mode/project-data";
import { WorkspacesController } from "../modules/workspaces/state/workspaces-controller";
import {
  mountWorkspacesPanel,
  type BellPendingSource,
  type WorkspacesPanelHandle,
} from "../modules/workspaces/panel/workspaces-panel";
import type { Project, ProjectId } from "../modules/workspaces/state/types";
import { findProject } from "../modules/workspaces/state/workspaces-reducer";
import { mountNotesPanel } from "../modules/notes/notes-panel";
import type { NotesPanelHandle, NotesSource } from "../modules/notes/types";
import { mountProjectPane, type ProjectPaneHandle } from "./project-pane";
import { createProjectWindows } from "./project-windows";
import { mountBreadcrumb, type BreadcrumbHandle } from "./breadcrumb";
import { type AppElements } from "./elements";
import type { TerminalRouter, TerminalRouterEvent } from "./terminal-router";
import { wireTerminalSummaries } from "./terminal-summaries-wiring";
import { trackLastSession, type LastSessionHandle } from "./last-session";

export interface WorkspacesBootstrapOptions {
  elements: AppElements;
  router: TerminalRouter;
  /**
   * F5: live OS window focus probe. Wired in AppController from window
   * focus/blur listeners so the bell wiring can suppress notifications while
   * the user is actively looking at the active project.
   */
  isWindowFocused: () => boolean;
  /** Projects that were running when polakapi last closed. */
  lastRunningProjectIds?: readonly string[];
}

export interface WorkspacesBootstrapHandle {
  controller: WorkspacesController;
  panel: WorkspacesPanelHandle;
  projectPane: ProjectPaneHandle;
  breadcrumb: BreadcrumbHandle;
  /** F3: disposed by AppController BEFORE controller.dispose() so the panel's
   * synchronous final flush lands in state before flushSaveWorkspaces runs. */
  notesPanel: NotesPanelHandle;
  lastSession: LastSessionHandle;
  unsubscribe: () => void;
}

/**
 * Wires the workspaces controller, sidebar panel, project pane sub-toolbar
 * and breadcrumb. Coordinates the TerminalRouter so the active project's
 * terminal grid mounts into the project-pane host on activation and detaches
 * (without dispose) on deactivation.
 */
export async function bootstrapWorkspaces(
  opts: WorkspacesBootstrapOptions,
): Promise<WorkspacesBootstrapHandle> {
  const { elements, router, isWindowFocused } = opts;

  const controller = await WorkspacesController.load();

  // F5: tiny bell bus. The router emits per-pane `bell-pending` events; the
  // panel only needs an `on(listener)` subscription. We re-broadcast the
  // router's events through this bus so the bootstrap can also synthesise a
  // reset event when a project becomes active (no router event would fire
  // for "the user just looked at the bells", so we do it here).
  type BellEvent = {
    type: "bell-pending";
    projectId: ProjectId;
    paneId: string;
    pending: boolean;
  };
  const bellListeners = new Set<(e: BellEvent) => void>();
  const bellSource: BellPendingSource = {
    on: (listener) => {
      bellListeners.add(listener);
      return () => {
        bellListeners.delete(listener);
      };
    },
  };
  const emitBell = (event: BellEvent): void => {
    for (const listener of bellListeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("Bell listener threw", error);
      }
    }
  };
  const unsubscribeRouterBell = router.on((event: TerminalRouterEvent) => {
    if (event.type !== "bell-pending") return;
    emitBell({
      type: "bell-pending",
      projectId: event.projectId,
      paneId: event.paneId,
      pending: event.pending,
    });
  });

  // F5: wire the router's notification context. The lookups are late-bound so
  // project renames flow into OS notifications without re-registration.
  router.setNotificationContext({
    getActiveProjectId: () => controller.getActiveProject()?.id ?? null,
    isWindowFocused,
    getProjectName: (projectId) =>
      findProject(controller.getState(), projectId)?.project.name ?? "",
    onBellPending: (projectId, paneId, pending) => {
      // Router already re-emits via its own listener path; nothing to do here
      // beyond satisfying the manager's interface. Kept as an explicit hook in
      // case a future feature wants per-manager analytics.
      void projectId;
      void paneId;
      void pending;
    },
  });

  const lastSession = trackLastSession({
    previous: opts.lastRunningProjectIds,
    counts: router,
    knownProjects: () =>
      new Set(controller.getState().workspaces.flatMap((ws) => ws.projects.map((p) => p.id))),
  });

  const panel = mountWorkspacesPanel({
    root: elements.sidebarLeft,
    controller,
    liveCounts: router,
    bellSource,
    lastSession,
    activeOnlyToggle: elements.activeProjectsOnlyToggle,
    onSuspendProject: (projectId) => router.getById(projectId)?.suspendAll(),
    onResumeProject: (projectId) => void router.getById(projectId)?.resumeAll(),
  });

  const unwireTerminalSummaries = wireTerminalSummaries({
    router,
    sidebarRoot: elements.sidebarLeft,
  });

  // Bridges native Finder drops and HTML5 URL/text drops into whichever pane
  // sits under the pointer. Workspaces' own finder-drop ignores drops outside
  // its panel, so the two listeners coexist without stealing from each other.
  const terminalDrop: TerminalDropHandle = attachTerminalDrop({
    gridEl: elements.gridEl,
    router,
  });

  // Track which projects have already restored their persisted specs so a
  // second activation does not re-spawn the panes.
  const restored = new Set<ProjectId>();

  /**
   * Close or reload the active project's terminals in this window only.
   * Other windows retain ownership of their panes. Running processes are
   * listed in a confirmation first.
   */
  // Overlapping batches would each snapshot the same layout and apply it again.
  let batchRunning = false;
  const runTerminalBatch = async (action: "Close" | "Reload"): Promise<void> => {
    if (batchRunning) return;
    const manager = router.getActive();
    if (!manager) return;
    const ids = manager.ids();
    if (ids.length === 0) return;

    batchRunning = true;
    try {
      showToast(
        `${action} affects only terminals in this window; other windows are unchanged.`,
        "info",
      );
      // A failed probe must not block the action; it only costs the warning.
      const running = await fetchRunningPanes().catch(() => []);
      const busy = busyPanes(ids, running);
      if (busy.length > 0) {
        const confirmed = await confirmModal({
          title: `${action} ${ids.length} terminal${ids.length === 1 ? "" : "s"}?`,
          message: busyMessage(busy),
          confirmLabel: `${action} anyway`,
          cancelLabel: "Cancel",
          danger: true,
        });
        if (!confirmed) return;
      }

      const admission = { expectedIds: ids, isCurrent: () => router.getActive() === manager };
      if (action === "Close") await closeAllPanes(manager, admission);
      else await reloadAllPanes(manager, admission);
    } finally {
      batchRunning = false;
    }
  };
  const projectWindows = await createProjectWindows({
    router,
    findProject: (projectId) => findProject(controller.getState(), projectId)?.project ?? null,
    persistSpecs: controller.replaceTerminalSpecs,
    persistLayout: controller.setProjectTerminalLayout,
    onBell: (projectId, paneId, pending) =>
      emitBell({ type: "bell-pending", projectId, paneId, pending }),
    onReturned: (projectId) => {
      // Adopted panes are the restore; a second restore would spawn duplicates.
      restored.add(projectId);
      const active = controller.getActiveProject();
      if (active?.id === projectId) void activateProject(active);
    },
  });
  router.setTearOffHandler((projectId, ptyId, x, y) => {
    const project = findProject(controller.getState(), projectId)?.project;
    if (project) void projectWindows.tearOff(project, ptyId, { x, y });
  });

  const projectPane = mountProjectPane({
    host: elements.projectPaneHost,
    gridEl: elements.gridEl,
    callbacks: {
      onAddTerminal: () => {
        const manager = router.getActive();
        if (!manager) return;
        void manager.addPane();
      },
      onOpenLayoutsMenu: (anchor) => {
        const manager = router.getActive();
        openLayoutTemplateMenu({
          trigger: anchor,
          templates: controller.getLayoutTemplates(),
          canSave: (manager?.size ?? 0) > 0,
          onApply: (template) => {
            const active = router.getActive();
            if (!active) return;
            void active.applyTemplate(template);
          },
          onSaveAs: (name) => {
            const active = router.getActive();
            if (!active) return;
            const template = buildLayoutTemplate(name, active.specs(), active.layoutSnapshot);
            if (!template) return;
            controller.saveLayoutTemplate(template);
            showToast(`Layout "${template.name}" saved`, "info");
          },
          onDelete: (templateId) => controller.deleteLayoutTemplate(templateId),
        });
      },
      onOpenInWindow: () => {
        const project = controller.getActiveProject();
        if (project) void projectWindows.detach(project).then(() => activateProject(project));
      },
      onBringBack: () => {
        const project = controller.getActiveProject();
        if (project) void projectWindows.bringBack(project.id);
      },
      onSuspendAll: () => router.getActive()?.suspendAll(),
      onResumeAll: () => void router.getActive()?.resumeAll(),
      onRunInAll: () => void runCommandInActivePanes(router),
      onCloseAll: () => void runTerminalBatch("Close"),
      onReloadAll: () => void runTerminalBatch("Reload"),
      onClearContextData: () => {
        const project = controller.getActiveProject();
        if (project) void clearProjectContextData(project);
      },
      onRevealFolder: (path) => {
        void revealFolder(path);
      },
      onOpenInEditor: (path) => {
        void preferredEditor().then((editor) => openInEditor(path, editor));
      },
      onOpenInShell: (path) => {
        void openInShell(path);
      },
      onSetActiveCli: (cliId) => {
        const active = controller.getActiveProject();
        if (!active) return;
        router.getById(active.id)?.setActiveCli(cliId);
        controller.setProjectActiveCli(active.id, cliId);
      },
      onSetTerminalView: (view) => {
        const active = controller.getActiveProject();
        if (!active) return;
        router.getById(active.id)?.views.setView(view);
        controller.setProjectTerminalView(active.id, view);
      },
    },
  });
  const breadcrumb = mountBreadcrumb({ host: elements.breadcrumbHost });

  // Also re-run off the router's counts-changed event (see subscription
  // below) since live count settles later than the suspended flag flip.
  const refreshSuspendResumeToggle = (): void => {
    const project = controller.getActiveProject();
    projectPane.setSuspendResumeCounts(
      project ? router.getCount(project.id) : 0,
      project ? router.getSuspendedCount(project.id) : 0,
    );
  };

  const activateProject = async (project: Project | null): Promise<void> => {
    if (!project) {
      router.unmount();
      return;
    }
    const detached = projectWindows.isDetached(project.id);
    projectPane.setDetached(detached);
    if (detached) {
      // The grid is in the project's own window: nothing to show here, bring
      // that window forward instead.
      router.unmount();
      refreshSuspendResumeToggle();
      void projectWindows.focus(project.id);
      return;
    }
    const manager = router.getOrCreate(project);
    router.mount(project.id, elements.gridEl);
    projectPane.setActiveCli(manager.getActiveCli());
    projectPane.setTerminalView(manager.views.view);
    if (!restored.has(project.id)) {
      restored.add(project.id);
      const specs = project.terminals ?? [];
      if (specs.length > 0) {
        await manager.restoreSpecs(specs);
      }
    }
    // Called directly since restoreSpecs's own spec-changed event can fire
    // before AppController has assigned `this.workspaces` on first boot.
    refreshSuspendResumeToggle();
  };

  const refreshActiveContext = (): void => {
    const project = controller.getActiveProject();
    const workspace = project
      ? (findProject(controller.getState(), project.id)?.workspace ?? null)
      : null;
    breadcrumb.update(workspace, project);
    projectPane.setActiveProject(project);
    refreshSuspendResumeToggle();
    if (project) elements.projectPaneHost.dataset.projectId = project.id;
    else delete elements.projectPaneHost.dataset.projectId;
  };

  const unsubscribeRouterSuspendToggle = router.on((event: TerminalRouterEvent) => {
    if (event.type === "counts-changed") refreshSuspendResumeToggle();
  });

  // PTY teardown for project deletion. Runs after the user confirms in the
  // modal and before the reducer removes the project — this keeps sidebar
  // listeners from reading liveCounts for an id state already dropped.
  const unwireDeleteHook = controller.setDeleteProjectHook(async (projectId) => {
    await projectWindows.deleteProject(projectId);
    restored.delete(projectId);
  });

  // F3: NotesSource adapter. The panel only needs a narrow view of the
  // controller — current active id, current notes for any id, a write path,
  // and a subscription that fires when the active project changes.
  const notesListeners = new Set<(pid: ProjectId | null) => void>();
  const notesSource: NotesSource = {
    getActiveProjectId: () => controller.getActiveProject()?.id ?? null,
    getNotes: (projectId) => controller.getProjectNotes(projectId),
    setNotes: (projectId, value) => controller.setProjectNotes(projectId, value),
    on: (_event, cb) => {
      notesListeners.add(cb);
      return () => {
        notesListeners.delete(cb);
      };
    },
  };

  const unsubscribeController = controller.on((event) => {
    if (event.type === "state-changed") {
      refreshActiveContext();
      // Forward path edits to the router so new panes pick up the new cwd.
      const active = controller.getActiveProject();
      if (active) router.onProjectPathChanged(active.id, active.path);
    }
    if (event.type === "active-project-changed") {
      refreshActiveContext();
      void activateProject(event.project);
      const pid = event.project?.id ?? null;
      // F5: clear any pending bells for the project the user just opened.
      // paneId="" is the panel-side convention for "clear all panes of this
      // project" (see workspaces-panel.ts coalesce logic).
      if (pid) {
        emitBell({ type: "bell-pending", projectId: pid, paneId: "", pending: false });
        lastSession.clear(pid);
      }
      for (const listener of notesListeners) {
        try {
          listener(pid);
        } catch (error) {
          console.error("Notes source listener threw", error);
        }
      }
    }
  });
  refreshActiveContext();
  // Restore on boot if a project was already active.
  void activateProject(controller.getActiveProject());

  const notesPanel = mountNotesPanel({
    elements: elements.notes,
    source: notesSource,
  });

  const unwireActivation = wireActivationShortcuts(controller);

  const unsubscribe = (): void => {
    router.setTearOffHandler(null);
    unwireTerminalSummaries();
    projectWindows.dispose();
    unwireActivation();
    terminalDrop.detach();
    unsubscribeController();
    unwireDeleteHook();
    unsubscribeRouterBell();
    unsubscribeRouterSuspendToggle();
    bellListeners.clear();
    router.setNotificationContext(null);
    notesListeners.clear();
    lastSession.dispose();
  };

  return { controller, panel, projectPane, breadcrumb, notesPanel, lastSession, unsubscribe };
}

async function runCommandInActivePanes(router: TerminalRouter): Promise<void> {
  const manager = router.getActive();
  if (!manager) return;
  const cmd = await promptModal({
    title: "Run command in all terminals",
    message: "The command will be sent followed by Enter to every open terminal of this project.",
    placeholder: "e.g. ls",
    confirmLabel: "Run",
  });
  if (!cmd) return;
  const payload = `${cmd}\r`;
  for (const id of manager.ids()) {
    void ptyWrite(id, payload);
  }
}

export type { Project };
