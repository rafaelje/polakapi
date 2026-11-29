import type { InsightContext } from "../modules/ram/ram-insights";
import type { PaneInfo } from "../modules/ram/ram-model";
import type { RamPanelOptions } from "../modules/ram/ram-panel";
import type { WorkspacesController } from "../modules/workspaces/state/workspaces-controller";
import { findProject } from "../modules/workspaces/state/workspaces-reducer";
import type { TerminalRouter } from "./terminal-router";

// What the memory tab needs from the main window: which project and CLI a
// terminal belongs to, and the ways to act on one.

export interface MemoryTabDeps {
  router: TerminalRouter;
  /** Null until the workspaces have loaded. */
  getController(): WorkspacesController | null;
  getLimits(): InsightContext;
}

export function memoryTabOptions(deps: MemoryTabDeps): Omit<RamPanelOptions, "isVisible"> {
  const { router } = deps;

  const describePane = (ptyId: string): PaneInfo | null => {
    const found = router.findPaneById(ptyId);
    if (!found || !found.manager.isLive(ptyId)) return null;
    const spec = found.manager.specs().find((candidate) => candidate.id === ptyId);
    const state = deps.getController()?.getState();
    const project = state ? findProject(state, found.manager.projectId)?.project : undefined;
    return {
      projectName: project?.name ?? null,
      cliId: spec?.cliId ?? "shell",
      title: router.summaryFor(ptyId) ?? spec?.title ?? null,
      lastActivityAt: found.pane.lastActivityAt,
    };
  };

  return {
    describePane,
    limits: () => deps.getLimits(),
    onSuspend: (ptyId) => router.findPaneById(ptyId)?.manager.suspendPane(ptyId),
    onReveal: (ptyId) => {
      const found = router.findPaneById(ptyId);
      const controller = deps.getController();
      if (!found || !controller) return;
      controller.setActiveProject(found.manager.projectId);
      requestAnimationFrame(() => found.manager.setFocus(ptyId, true));
    },
    // The limits live in the toolbar's RAM menu.
    onOpenLimits: () => document.getElementById("memory-indicator")?.click(),
  };
}
