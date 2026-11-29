import { invoke } from "../shared/tauri/invoke";
import {
  loadSummariesEnabled,
  watchSummariesEnabled,
} from "../modules/settings/terminal-summary-preferences";
import { mountProjectTerminals } from "../modules/workspaces/panel/project-terminals";
import type { ProjectId } from "../modules/workspaces/state/types";
import { TerminalSummaries } from "./terminal-summaries";
import type { TerminalRouter } from "./terminal-router";

const TICK_MS = 2_000;
const FOCUS_ATTEMPTS = 20;

export interface TerminalSummariesWiringOptions {
  router: TerminalRouter;
  sidebarRoot: HTMLElement;
}

/** Feeds the sidebar's per-project terminal list and keeps its summaries fresh. */
export function wireTerminalSummaries(opts: TerminalSummariesWiringOptions): () => void {
  const { router, sidebarRoot } = opts;
  const summaries = new TerminalSummaries({
    livePanes: () => router.livePanes(),
    readScreen: (paneId, maxLines) =>
      router.findPaneById(paneId)?.pane.readScreen(maxLines) ?? null,
    summarize: (request) =>
      invoke<string>("terminal_summarize", { ...request }, { toastOnError: false }),
  });

  const focusPane = (projectId: ProjectId, paneId: string, attempt = 0): void => {
    const manager = router.getActive();
    if (manager?.projectId === projectId && manager.get(paneId)) {
      manager.setFocus(paneId, true);
      return;
    }
    if (attempt < FOCUS_ATTEMPTS) {
      requestAnimationFrame(() => focusPane(projectId, paneId, attempt + 1));
    }
  };

  const unmountList = mountProjectTerminals({
    root: sidebarRoot,
    source: summaries,
    onSelect: (projectId, paneId) => focusPane(projectId, paneId),
  });

  router.setTabSummaries((paneId) => summaries.summaryFor(paneId));
  const unsubscribeTabs = summaries.on((projectId) => router.getById(projectId)?.views.refresh());

  const unsubscribeRouter = router.on((event) => {
    if (event.type === "panes-changed" || event.type === "counts-changed") summaries.sync();
    else if (event.type === "bell-pending") summaries.setAttention(event.paneId, event.pending);
  });
  const unsubscribeOutput = router.onPaneOutput((paneId) => summaries.noteOutput(paneId));
  summaries.sync();

  let disposed = false;
  let unwatch: (() => void) | null = null;
  void loadSummariesEnabled().then((enabled) => {
    if (!disposed) summaries.setEnabled(enabled);
  });
  void watchSummariesEnabled((enabled) => summaries.setEnabled(enabled)).then((stop) => {
    if (disposed) stop();
    else unwatch = stop;
  });

  const timer = setInterval(() => {
    if (!document.hidden) void summaries.tick();
  }, TICK_MS);

  return () => {
    disposed = true;
    clearInterval(timer);
    unwatch?.();
    unsubscribeOutput();
    unsubscribeRouter();
    unsubscribeTabs();
    router.setTabSummaries(null);
    unmountList();
    summaries.dispose();
  };
}
