import { cliLogo } from "../../../shared/cli-logos";
import type { ProjectId } from "../state/types";

// Indented list of a project's open terminals under its sidebar row: CLI logo
// plus a one-line summary of what that terminal is doing. It wraps onto its
// own full-width line inside the row, so clicks still activate the project
// before the terminal is focused. Attached by
// `data-project-id` so the panel's own render tree stays untouched; a
// MutationObserver re-attaches lists whenever the panel re-renders its rows.

export interface ProjectTerminalItem {
  paneId: string;
  cliId: string;
  label: string;
  summary: string | null;
  /** The summary is a quick local label until the AI one arrives. */
  provisional?: boolean;
  pending: boolean;
  /** Output is flowing; shows the loading spinner on this terminal. */
  working: boolean;
  /** The terminal rang its bell; outranks the other states. */
  attention: boolean;
}

export type TerminalItemState = "attention" | "working" | "ready";

const STATE_COPY: Record<TerminalItemState, string> = {
  attention: "Needs attention",
  working: "Running",
  ready: "Ready",
};

/** Same precedence as the project row: attention, then running, then ready. */
export function terminalItemState(item: ProjectTerminalItem): TerminalItemState {
  if (item.attention) return "attention";
  return item.working ? "working" : "ready";
}

export interface ProjectTerminalSource {
  itemsFor(projectId: ProjectId): ProjectTerminalItem[];
  on(listener: (projectId: ProjectId) => void): () => void;
}

export interface ProjectTerminalsOptions {
  root: HTMLElement;
  source: ProjectTerminalSource;
  /** Runs after the row's own click handler has activated the project. */
  onSelect(this: void, projectId: ProjectId, paneId: string): void;
}

const LIST_CLASS = "ws-project-terminals";

export function mountProjectTerminals(opts: ProjectTerminalsOptions): () => void {
  const { root, source, onSelect } = opts;

  const rowsFor = (projectId?: ProjectId): HTMLElement[] =>
    [...root.querySelectorAll<HTMLElement>(".ws-project-row[data-project-id]")].filter(
      (row) => projectId === undefined || row.dataset.projectId === projectId,
    );

  const render = (row: HTMLElement): void => {
    const projectId = row.dataset.projectId as ProjectId;
    let list = row.querySelector<HTMLElement>(`:scope > .${LIST_CLASS}`);
    if (!list) {
      list = document.createElement("div");
      list.className = LIST_CLASS;
      list.setAttribute("role", "list");
      row.append(list);
    }
    const items = source.itemsFor(projectId);
    list.replaceChildren(...items.map((item) => renderItem(projectId, item)));
    list.hidden = items.length === 0;
    row.classList.toggle("has-terminals", items.length > 0);
  };

  const renderItem = (projectId: ProjectId, item: ProjectTerminalItem): HTMLElement => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ws-terminal-item";
    button.setAttribute("role", "listitem");
    button.dataset.paneId = item.paneId;
    button.dataset.cliId = item.cliId;
    button.classList.toggle("pending", item.pending);
    const logo = cliLogo(item.cliId, 13);
    const text = document.createElement("span");
    text.className = "ws-terminal-summary";
    text.textContent = item.summary ?? item.label;
    text.classList.toggle("is-fallback", item.summary === null);
    text.classList.toggle("is-provisional", item.provisional === true);
    const state = terminalItemState(item);
    const indicator = document.createElement("span");
    indicator.className = "ws-terminal-status";
    indicator.setAttribute("aria-hidden", "true");
    button.dataset.state = state;
    if (logo) button.append(logo);
    button.append(text, indicator);
    button.title = `${item.summary ? `${item.label} — ${item.summary}` : item.label} (${STATE_COPY[state]})`;
    button.setAttribute("aria-label", `Go to ${button.title}`);
    // The row's click handler activates the project; focusing the pane waits
    // for that so it lands on the freshly mounted grid.
    button.addEventListener("click", (event) => {
      if (event.shiftKey || event.metaKey || event.ctrlKey) return;
      requestAnimationFrame(() => onSelect(projectId, item.paneId));
    });
    button.addEventListener("dblclick", (event) => event.stopPropagation());
    return button;
  };

  const attachMissing = (): void => {
    for (const row of rowsFor()) {
      if (!row.querySelector(`:scope > .${LIST_CLASS}`)) render(row);
    }
  };

  attachMissing();
  const observer = new MutationObserver(attachMissing);
  observer.observe(root, { childList: true, subtree: true });
  const unsubscribe = source.on((projectId) => {
    for (const row of rowsFor(projectId)) render(row);
  });

  return () => {
    observer.disconnect();
    unsubscribe();
    for (const list of root.querySelectorAll(`.${LIST_CLASS}`)) list.remove();
  };
}
