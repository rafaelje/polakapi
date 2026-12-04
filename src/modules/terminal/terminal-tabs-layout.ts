import { setCliLabel } from "../../shared/cli-logos";
import type { TerminalPane } from "./terminal-pane";

// Tabs view of a project's terminals: one tab per pane in layout order and a
// single visible pane, the focused one. The split layout tree is left as is,
// so switching back to the grid restores it exactly.

export interface TerminalTab {
  id: string;
  cliId: string;
  label: string;
  title: string;
}

export interface TerminalTabsOptions {
  tabs: readonly TerminalTab[];
  activeId: string | null;
  onSelect(this: void, id: string): void;
  onClose(this: void, id: string): void;
  onAdd(this: void): void;
}

const STRIP_CLASS = "terminal-tabs";
const BODY_CLASS = "terminal-tab-body";
export const HIDDEN_TAB_CLASS = "is-tab-hidden";

/** Rebuilds `grid` as a tab strip over a body holding every pane. */
export function layoutTerminalTabs(
  grid: HTMLElement,
  panes: ReadonlyMap<string, TerminalPane>,
  options: TerminalTabsOptions,
  refit: () => void,
): void {
  for (const pane of panes.values()) pane.el.remove();
  grid.replaceChildren();
  const strip = document.createElement("div");
  strip.className = STRIP_CLASS;
  strip.setAttribute("role", "tablist");
  strip.setAttribute("aria-label", "Terminals");
  const body = document.createElement("div");
  body.className = BODY_CLASS;
  for (const tab of options.tabs) {
    const pane = panes.get(tab.id);
    if (!pane) continue;
    pane.el.style.flex = "1 1 0px";
    body.append(pane.el);
  }
  grid.append(strip, body);
  updateTerminalTabs(grid, panes, options);
  requestAnimationFrame(refit);
}

/** Refreshes the strip and pane visibility in place; no-op outside tabs view. */
export function updateTerminalTabs(
  grid: HTMLElement,
  panes: ReadonlyMap<string, TerminalPane>,
  options: TerminalTabsOptions,
): void {
  const strip = grid.querySelector<HTMLElement>(`:scope > .${STRIP_CLASS}`);
  if (!strip) return;
  const activeId =
    options.activeId && options.tabs.some((tab) => tab.id === options.activeId)
      ? options.activeId
      : (options.tabs[0]?.id ?? null);
  strip.replaceChildren(
    ...options.tabs.map((tab) => renderTab(tab, tab.id === activeId, options)),
    renderAdd(options),
  );
  for (const [id, pane] of panes) {
    pane.el.classList.toggle(HIDDEN_TAB_CLASS, id !== activeId);
    pane.setConversationAvailable(id === activeId);
  }
}

function renderTab(tab: TerminalTab, active: boolean, options: TerminalTabsOptions): HTMLElement {
  const button = document.createElement("div");
  button.className = "terminal-tab";
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", String(active));
  button.tabIndex = active ? 0 : -1;
  button.dataset.ptyId = tab.id;
  button.title = tab.title;
  const label = document.createElement("span");
  label.className = "terminal-tab-label";
  setCliLabel(label, tab.cliId, tab.label);
  const close = document.createElement("button");
  close.type = "button";
  close.className = "terminal-tab-close";
  close.textContent = "×";
  close.setAttribute("aria-label", `Close ${tab.label}`);
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    options.onClose(tab.id);
  });
  button.addEventListener("click", () => options.onSelect(tab.id));
  button.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      options.onSelect(tab.id);
    }
  });
  button.addEventListener("auxclick", (event) => {
    if (event.button === 1) options.onClose(tab.id);
  });
  button.append(label, close);
  return button;
}

function renderAdd(options: TerminalTabsOptions): HTMLElement {
  const add = document.createElement("button");
  add.type = "button";
  add.className = "terminal-tab-add";
  add.textContent = "+";
  add.title = "New terminal";
  add.setAttribute("aria-label", "New terminal");
  add.addEventListener("click", () => options.onAdd());
  return add;
}

/**
 * Tab labels: what the terminal is doing when a summary exists, otherwise the
 * CLI name, numbered when a project runs the same CLI twice.
 */
export function terminalTabLabels(
  entries: ReadonlyArray<{
    id: string;
    cliId: string;
    name: string;
    title: string;
    summary?: string | null;
  }>,
): TerminalTab[] {
  const seen = new Map<string, number>();
  return entries.map((entry) => {
    const count = (seen.get(entry.name) ?? 0) + 1;
    seen.set(entry.name, count);
    const name = count > 1 ? `${entry.name} ${count}` : entry.name;
    return {
      id: entry.id,
      cliId: entry.cliId,
      label: entry.summary || name,
      title: entry.summary ? `${name} — ${entry.summary}` : entry.title || name,
    };
  });
}
