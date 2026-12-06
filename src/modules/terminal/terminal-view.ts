import type { TerminalView } from "../workspaces/state/types";
import { resolveProfile } from "./cli-registry";
import type { TerminalLayoutNode, TerminalLayoutPath } from "./terminal-layout";
import type { TerminalPane } from "./terminal-pane";
import { layoutTerminalSplits } from "./terminal-split-layout";
import {
  HIDDEN_TAB_CLASS,
  layoutTerminalTabs,
  terminalTabLabels,
  updateTerminalTabs,
  type TerminalTabsOptions,
} from "./terminal-tabs-layout";
import type { TerminalSpec } from "./types";

/** The parts of TerminalManager the view renderer reads and drives. */
export interface TerminalViewHost {
  readonly gridEl: HTMLElement;
  readonly focusedPaneId: string | null;
  readonly layoutSnapshot: TerminalLayoutNode | null;
  ids(): string[];
  specs(): TerminalSpec[];
  refit(): void;
  setFocus(id: string, focusTerm?: boolean): void;
  close(id: string): void | Promise<void>;
  addPane(): Promise<unknown>;
  updateSplitRatio(path: TerminalLayoutPath, ratio: number): void;
}

/**
 * Draws a project's panes either as the split grid or as tabs. In tabs the
 * focused pane is the visible one, so every focus path (shortcuts, sidebar,
 * clicks) also switches tabs; the split layout tree is never touched.
 */
/** What a pane is doing, for tab labels; null when there is no summary yet. */
export type TerminalSummaryLookup = (paneId: string) => string | null;

export class TerminalViewRenderer {
  private lastActive: string | null = null;
  private summaryFor: TerminalSummaryLookup | null = null;

  constructor(
    private readonly host: TerminalViewHost,
    private readonly panes: ReadonlyMap<string, TerminalPane>,
    private current: TerminalView = "grid",
  ) {
    host.gridEl.addEventListener("keydown", (event) => {
      if (
        this.current !== "tabs" ||
        !(event.target instanceof Element) ||
        !event.target.closest(".terminal-tabs")
      )
        return;
      const id = host.focusedPaneId;
      if (id) panes.get(id)?.handleConversationShortcut(event);
    });
  }

  get view(): TerminalView {
    return this.current;
  }

  setView(view: TerminalView): void {
    if (this.current === view) return;
    this.current = view;
    const first = this.host.ids()[0];
    if (view === "tabs" && !this.host.focusedPaneId && first) this.host.setFocus(first);
    this.render();
    const focused = this.host.focusedPaneId;
    if (focused) this.panes.get(focused)?.focus();
  }

  setSummaryLookup(lookup: TerminalSummaryLookup | null): void {
    this.summaryFor = lookup;
    this.refresh();
  }

  render(): void {
    const grid = this.host.gridEl;
    if (this.current === "tabs") {
      layoutTerminalTabs(grid, this.panes, this.tabsOptions(), () => this.host.refit());
      return;
    }
    for (const pane of this.panes.values()) {
      pane.setConversationAvailable(false);
      pane.el.classList.remove(HIDDEN_TAB_CLASS);
    }
    layoutTerminalSplits(grid, this.host.layoutSnapshot, this.panes, {
      refit: () => this.host.refit(),
      onRatioChange: (path, ratio) => this.host.updateSplitRatio(path, ratio),
    });
  }

  /** Labels or the pane set changed without a full relayout. */
  refresh(): void {
    if (this.current === "tabs")
      updateTerminalTabs(this.host.gridEl, this.panes, this.tabsOptions());
  }

  focusChanged(id: string): void {
    if (this.current !== "tabs") return;
    this.refresh();
    // A pane that was hidden has no size yet; fit it once it is visible.
    if (id !== this.lastActive) requestAnimationFrame(() => this.panes.get(id)?.fit());
    this.lastActive = id;
  }

  private tabsOptions(): TerminalTabsOptions {
    const specs = new Map(this.host.specs().map((spec) => [spec.id, spec]));
    const tabs = terminalTabLabels(
      this.host.ids().map((id) => {
        const profile = resolveProfile(specs.get(id)?.cliId);
        return {
          id,
          cliId: profile.codeModeFor ?? profile.id,
          name: profile.kind === "shell" ? "Shell" : profile.label,
          title: this.panes.get(id)?.titleEl.textContent ?? "",
          summary: this.summaryFor?.(id) ?? null,
        };
      }),
    );
    return {
      tabs,
      activeId: this.host.focusedPaneId,
      onSelect: (id) => this.host.setFocus(id, true),
      onClose: (id) => void this.host.close(id),
      onAdd: () => void this.host.addPane(),
    };
  }
}
