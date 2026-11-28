import { cliLogo } from "../../shared/cli-logos";
import { invoke } from "../../shared/tauri/invoke";
import {
  buildInsights,
  type Insight,
  type InsightAction,
  type InsightContext,
} from "./ram-insights";
import {
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  buildModel,
  formatBytes,
  formatDuration,
  formatShare,
  terminalName,
  type PaneInfo,
  type RamCategory,
  type RamModel,
  type TerminalUse,
} from "./ram-model";
import type { MemoryReport } from "./types";

// The "memory" tab of the bottom panel: how much memory polakapi and
// everything running in its terminals use, what stands out in it, and the
// breakdown of each terminal. Data comes from the Rust `memory_report`
// command and is refreshed while the tab is on screen.

export interface RamPanelOptions {
  isVisible: () => boolean;
  /** What this window knows about a terminal: its project, CLI and activity. */
  describePane?: (ptyId: string) => PaneInfo | null;
  limits?: () => InsightContext;
  onSuspend?: (ptyId: string) => void;
  onReveal?: (ptyId: string) => void;
  onOpenLimits?: () => void;
  load?: () => Promise<MemoryReport>;
  now?: () => number;
  refreshMs?: number;
}

export interface RamPanelHandle {
  activate(): void;
  refresh(): Promise<void>;
  dispose(): void;
}

const REFRESH_MS = 5_000;
/** A reload slower than this dims the previous numbers instead of blanking them. */
const STALE_AFTER_MS = 250;
const ACTIVE_WITHIN_MS = 15_000;
const APP_ROW = "app";
const SVG_NS = "http://www.w3.org/2000/svg";

const ICONS = {
  caret: "M9 6l6 6-6 6",
  alert: "M12 4.5l8.5 15h-17zM12 10.5v4M12 17.4v.1",
} as const;

function icon(name: keyof typeof ICONS, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("ram-icon", className);
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** One whole split by category; `scale` shortens it against the largest row. */
function splitBar(parts: Record<RamCategory, number>, scale = 1): HTMLElement {
  const present = CATEGORY_ORDER.filter((category) => parts[category] > 0);
  const bar = el("div", "ram-split");
  bar.setAttribute("role", "img");
  bar.setAttribute(
    "aria-label",
    present
      .map((category) => `${CATEGORY_LABEL[category]} ${formatBytes(parts[category])}`)
      .join(", "),
  );
  const fill = el("div", "ram-split-fill");
  fill.style.width = `${Math.min(1, Math.max(0, scale)) * 100}%`;
  for (const category of present) {
    const segment = el("span", `ram-seg ram-seg--${category}`);
    segment.style.flexGrow = String(parts[category]);
    segment.title = `${CATEGORY_LABEL[category]}: ${formatBytes(parts[category])}`;
    fill.append(segment);
  }
  bar.append(fill);
  return bar;
}

function categoryNote(model: RamModel, category: RamCategory): string {
  if (category === "agents") {
    const agents = model.terminals.filter((terminal) => terminal.agentBytes > 0).length;
    return agents > 0 ? plural(agents, "terminal") : "";
  }
  if (category === "mcp") {
    if (model.serverInstances === 0) return "";
    const servers = plural(model.serverInstances, "server");
    return model.launcherBytes > 0
      ? `${servers}, ${formatBytes(model.launcherBytes)} in launchers`
      : servers;
  }
  if (category === "app") {
    return model.app.webViewBytes > 0 ? `window ${formatBytes(model.app.webViewBytes)}` : "";
  }
  const commands = model.terminals.reduce((count, terminal) => count + terminal.commands.length, 0);
  return commands > 0 ? `${commands} running` : "";
}

function overviewNodes(model: RamModel): { head: HTMLElement; nodes: HTMLElement[] } {
  const total = el("p", "ram-total");
  total.append(
    el("strong", "ram-total-figure", formatBytes(model.bytes)),
    " in use by polakapi and everything running in its terminals",
  );
  const head = el("div", "ram-overview-head");
  head.append(total);

  const { totalBytes, availableBytes, swapUsedBytes } = model.system;
  const context = [
    `${formatShare(model.bytes, totalBytes)} of this computer's ${formatBytes(totalBytes)}`,
    `${formatBytes(availableBytes)} free`,
  ];
  if (swapUsedBytes > 0) context.push(`${formatBytes(swapUsedBytes)} of swap in use`);

  const legend = el("ul", "ram-legend");
  for (const category of CATEGORY_ORDER) {
    const row = el("li", "ram-legend-row");
    if (model.byCategory[category] <= 0) row.classList.add("ram-legend-row--none");
    row.append(
      el("span", `ram-key ram-seg--${category}`),
      el("span", "ram-legend-name", CATEGORY_LABEL[category]),
      el("span", "ram-legend-note", categoryNote(model, category)),
      el("span", "ram-amount", formatBytes(model.byCategory[category])),
      el("span", "ram-share", formatShare(model.byCategory[category], model.bytes)),
    );
    legend.append(row);
  }

  const measure = el(
    "p",
    "ram-footnote",
    model.measure === "footprint"
      ? "Measured as memory footprint, the figure the system's own monitor shows."
      : "Measured as resident memory: pages shared between processes are counted in each, so totals run high.",
  );
  const nodes = [
    head,
    el("p", "ram-context", context.join(" · ")),
    splitBar(model.byCategory),
    legend,
    measure,
  ];
  return { head, nodes };
}

function insightNodes(
  insights: readonly Insight[],
  model: RamModel,
  canRun: (action: InsightAction) => boolean,
  run: (action: InsightAction) => void,
): HTMLElement[] {
  const heading = el("h3", "ram-heading", "What stands out");
  if (insights.length === 0) {
    const quiet = el(
      "p",
      "ram-quiet",
      model.terminals.length === 0
        ? "Nothing to flag: no terminals are open."
        : "Nothing stands out: nothing here is holding an unusual amount of memory.",
    );
    return [heading, quiet];
  }
  const list = el("ul", "ram-insight-list");
  for (const insight of insights) {
    const item = el("li", "ram-insight");
    item.dataset.ramAt = `insight:${insight.id}`;
    const amount = el(
      "span",
      "ram-insight-amount",
      insight.bytes > 0 ? formatBytes(insight.bytes) : "",
    );
    const body = el("div", "ram-insight-body");
    const title = el("p", "ram-insight-title");
    if (insight.warning) {
      item.classList.add("ram-insight--warning");
      title.append(
        icon("alert", "ram-icon--alert"),
        el("span", "ram-visually-hidden", "Warning: "),
      );
    }
    title.append(insight.title);
    body.append(title, el("p", "ram-insight-detail", insight.detail));
    item.append(amount, body);
    const action = insight.action;
    if (action && canRun(action)) {
      const button = el("button", "ram-action", action.label);
      button.type = "button";
      button.dataset.ramKey = `insight:${insight.id}`;
      button.addEventListener("click", () => run(action));
      item.append(button);
    }
    list.append(item);
  }
  return [heading, list];
}

function part(category: RamCategory, name: string, note: string, bytes: number): HTMLElement {
  const row = el("li", "ram-part");
  row.append(
    el("span", `ram-key ram-seg--${category}`),
    el("span", "ram-part-name", name),
    el("span", "ram-part-note", note),
    el("span", "ram-amount", formatBytes(bytes)),
  );
  return row;
}

function terminalParts(terminal: TerminalUse): HTMLElement[] {
  const parts: HTMLElement[] = [];
  if (terminal.agentBytes > 0) {
    parts.push(part("agents", terminal.cliLabel, "the agent itself", terminal.agentBytes));
  }
  for (const server of terminal.servers) {
    const notes = ["MCP server"];
    if (server.launcherBytes > 0) {
      notes.push(`includes a ${formatBytes(server.launcherBytes)} launcher`);
    }
    if (server.processes - server.launchers > 1) {
      notes.push(plural(server.processes - server.launchers, "process", "processes"));
    }
    parts.push(part("mcp", server.name, notes.join(" · "), server.bytes));
  }
  for (const command of terminal.commands) {
    const notes = [command.byAgent ? "run by the agent" : "command"];
    notes.push(`running for ${formatDuration(command.uptimeSecs * 1000)}`);
    if (command.processes > 1) notes.push(plural(command.processes, "process", "processes"));
    parts.push(part("commands", command.name, notes.join(" · "), command.bytes));
  }
  if (terminal.shellBytes > 0) parts.push(part("commands", "Shell", "", terminal.shellBytes));
  return parts;
}

function activityText(terminal: TerminalUse): string {
  if (terminal.idleMs === null) return "";
  if (terminal.idleMs < ACTIVE_WITHIN_MS) return "active";
  return `idle ${formatDuration(terminal.idleMs)}`;
}

interface RowView {
  key: string;
  logo: SVGSVGElement | null;
  name: string;
  title: string;
  state: string;
  bytes: number;
  byCategory: Record<RamCategory, number>;
  parts: HTMLElement[];
  actions: HTMLElement[];
}

function renderRow(
  view: RowView,
  largest: number,
  expanded: Set<string>,
  toggle: (key: string) => void,
): HTMLElement {
  const item = el("li", "ram-row-item");
  item.dataset.ramAt = `row:${view.key}`;
  const open = expanded.has(view.key);
  const detailId = `ram-detail-${view.key}`;

  const row = el("button", "ram-row");
  row.type = "button";
  row.dataset.ramKey = `row:${view.key}`;
  row.setAttribute("aria-expanded", String(open));
  row.setAttribute("aria-controls", detailId);
  row.addEventListener("click", () => toggle(view.key));

  const name = el("span", "ram-row-name");
  name.append(el("span", "ram-row-label", view.name));
  if (view.title) name.append(el("span", "ram-row-title", view.title));
  const logo = el("span", "ram-row-logo");
  if (view.logo) logo.append(view.logo);
  row.append(
    icon("caret", "ram-icon--caret"),
    logo,
    name,
    el("span", "ram-row-state", view.state),
    splitBar(view.byCategory, largest > 0 ? view.bytes / largest : 0),
    el("span", "ram-amount", formatBytes(view.bytes)),
  );
  item.append(row);

  const detail = el("div", "ram-detail");
  detail.id = detailId;
  detail.hidden = !open;
  const parts = el("ul", "ram-parts");
  parts.append(...view.parts);
  detail.append(parts);
  if (view.actions.length > 0) {
    const actions = el("div", "ram-detail-actions");
    actions.append(...view.actions);
    detail.append(actions);
  }
  item.append(detail);
  return item;
}

function actionButton(label: string, key: string, onClick: () => void): HTMLButtonElement {
  const button = el("button", "ram-action", label);
  button.type = "button";
  button.dataset.ramKey = key;
  button.addEventListener("click", onClick);
  return button;
}

interface Anchor {
  key: string;
  /** How far below the top of the scrolled view it sits. */
  offset: number;
}

function anchors(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("[data-ram-at]")];
}

/** The first thing still on screen, so it can be put back where it was. */
function findAnchor(scroller: HTMLElement, root: HTMLElement): Anchor | null {
  const top = scroller.getBoundingClientRect().top;
  for (const node of anchors(root)) {
    const box = node.getBoundingClientRect();
    if (box.bottom > top) return { key: node.dataset.ramAt ?? "", offset: box.top - top };
  }
  return null;
}

function restoreAnchor(scroller: HTMLElement, root: HTMLElement, anchor: Anchor | null): void {
  const node = anchor && anchors(root).find((candidate) => candidate.dataset.ramAt === anchor.key);
  if (!anchor || !node) return;
  const offset = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  scroller.scrollTop += offset - anchor.offset;
}

export function mountRamPanel(host: HTMLElement, opts: RamPanelOptions): RamPanelHandle {
  const now = opts.now ?? Date.now;
  const describe = opts.describePane ?? (() => null);
  const fetchReport =
    opts.load ?? (() => invoke<MemoryReport>("memory_report", undefined, { toastOnError: false }));

  host.replaceChildren();
  const root = el("div", "ram-panel");
  // Only on screen while there is something to say: the first read, or a failure.
  const notice = el("div", "ram-notice");
  const status = el("span", "ram-status");
  status.setAttribute("role", "status");
  const retryButton = el("button", "ram-refresh", "Try again");
  retryButton.type = "button";
  retryButton.hidden = true;
  notice.append(status, retryButton);
  const refreshButton = el("button", "ram-refresh", "Refresh");
  refreshButton.type = "button";
  refreshButton.dataset.ramKey = "refresh";
  const overview = el("section", "ram-overview");
  overview.dataset.ramAt = "overview";
  const insightsHost = el("section", "ram-insights");
  const terminalsHost = el("section", "ram-terminals");
  const body = el("div", "ram-body");
  body.hidden = true;
  body.append(overview, insightsHost, terminalsHost);
  root.append(notice, body);
  host.append(root);

  const expanded = new Set<string>();
  /** What each section currently says, to leave it alone when nothing changed. */
  const shown = new Map<HTMLElement, string>();
  /** The terminals in the order they are listed; kept while the tab stays open. */
  let order: string[] = [];
  let report: MemoryReport | null = null;
  let disposed = false;
  let loading = false;
  let pressing = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const canRun = (action: InsightAction): boolean => {
    if (action.kind === "limits") return opts.onOpenLimits !== undefined;
    const handler = action.kind === "suspend" ? opts.onSuspend : opts.onReveal;
    return handler !== undefined && describe(action.ptyId) !== null;
  };

  const run = (action: InsightAction): void => {
    if (action.kind === "limits") opts.onOpenLimits?.();
    else if (action.kind === "reveal") opts.onReveal?.(action.ptyId);
    else {
      opts.onSuspend?.(action.ptyId);
      // The process tree takes a moment to go away.
      setTimeout(() => void load(), 600);
    }
  };

  const toggle = (key: string): void => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    render();
  };

  const terminalRow = (terminal: TerminalUse): RowView => {
    const known = describe(terminal.ptyId) !== null;
    const actions: HTMLElement[] = [];
    if (known && opts.onReveal) {
      actions.push(
        actionButton("Show terminal", `reveal:${terminal.ptyId}`, () =>
          run({ kind: "reveal", ptyId: terminal.ptyId, label: "" }),
        ),
      );
    }
    if (known && opts.onSuspend) {
      actions.push(
        actionButton("Suspend", `suspend:${terminal.ptyId}`, () =>
          run({ kind: "suspend", ptyId: terminal.ptyId, label: "" }),
        ),
      );
    }
    return {
      key: terminal.ptyId,
      logo: cliLogo(terminal.cliId, 14),
      name: terminalName(terminal),
      title: terminal.title ?? "",
      state: activityText(terminal),
      bytes: terminal.bytes,
      byCategory: terminal.byCategory,
      parts: terminalParts(terminal),
      actions,
    };
  };

  const terminalNodes = (model: RamModel): { nodes: HTMLElement[]; state: string } => {
    // Memory moves all the time; rows that traded places on every read would
    // be impossible to follow. New terminals join at the end, and the list is
    // ranked again when the user asks for a refresh or reopens the tab.
    const byId = new Map(model.terminals.map((terminal) => [terminal.ptyId, terminal]));
    order = order.filter((id) => byId.has(id));
    const listedIds = new Set(order);
    for (const terminal of model.terminals) {
      if (!listedIds.has(terminal.ptyId)) order.push(terminal.ptyId);
    }
    const listed = order.flatMap((id) => byId.get(id) ?? []);
    const ranked = listed.every((terminal, index) => terminal === model.terminals[index]);

    const head = el("div", "ram-section-head");
    head.append(el("h3", "ram-heading", "Terminals"));
    if (listed.length > 1) {
      head.append(
        el("span", "ram-heading-note", ranked ? "largest first" : "Refresh to sort by size again"),
      );
    }

    const rows = listed.map(terminalRow);
    rows.push({
      key: APP_ROW,
      logo: null,
      name: "polakapi itself",
      title: "the app and the window that draws it",
      state: "",
      bytes: model.app.bytes,
      byCategory: { agents: 0, mcp: 0, commands: 0, app: model.app.bytes },
      parts: model.app.parts.map((entry) => part("app", entry.name, "", entry.bytes)),
      actions: [],
    });
    const largest = Math.max(...rows.map((row) => row.bytes));
    const list = el("ul", "ram-rows");
    list.append(...rows.map((row) => renderRow(row, largest, expanded, toggle)));
    const state = [...expanded].sort().join(",");
    if (listed.length > 0) return { nodes: [head, list], state };
    const empty = el(
      "p",
      "ram-empty",
      "No terminals are open. Start one and its agent, MCP servers and commands show up here.",
    );
    return { nodes: [head, empty, list], state };
  };

  /** Puts a section's new content on screen, unless it says what is already there. */
  const commit = (
    section: HTMLElement,
    nodes: HTMLElement[],
    state = "",
    beforeShowing?: () => void,
  ): boolean => {
    const signature = `${nodes.map((node) => node.textContent).join("\n")}\n${state}`;
    if (shown.get(section) === signature) return false;
    shown.set(section, signature);
    beforeShowing?.();
    section.replaceChildren(...nodes);
    return true;
  };

  const render = (): void => {
    if (!report) return;
    const model = buildModel(report, describe, now());
    const context = opts.limits?.() ?? { limitMb: 0, idleMinutes: 0 };
    const focused = document.activeElement;
    const focusKey =
      focused instanceof HTMLElement && root.contains(focused) ? focused.dataset.ramKey : undefined;
    const scrollTop = host.scrollTop;
    const anchor = findAnchor(host, root);

    const overviewDraft = overviewNodes(model);
    const terminalsDraft = terminalNodes(model);
    const changed = [
      commit(overview, overviewDraft.nodes, "", () => overviewDraft.head.append(refreshButton)),
      commit(insightsHost, insightNodes(buildInsights(model, context), model, canRun, run)),
      commit(terminalsHost, terminalsDraft.nodes, terminalsDraft.state),
    ].some(Boolean);
    body.hidden = false;
    if (!changed) return;

    // Whatever was replaced, the reader stays where they were: same scroll
    // position, corrected for anything above that grew or shrank, and the
    // focus back on the same control without the browser scrolling to it.
    host.scrollTop = scrollTop;
    restoreAnchor(host, root, anchor);
    if (focusKey && !root.contains(document.activeElement)) {
      const again = [...root.querySelectorAll<HTMLElement>("[data-ram-key]")].find(
        (node) => node.dataset.ramKey === focusKey,
      );
      again?.focus({ preventScroll: true });
    }
  };

  async function load(): Promise<void> {
    if (disposed || loading) return;
    loading = true;
    retryButton.hidden = true;
    if (!report) status.textContent = "Reading memory…";
    const stale = setTimeout(() => root.classList.add("ram-panel--stale"), STALE_AFTER_MS);
    try {
      const next = await fetchReport();
      if (disposed) return;
      report = next;
      status.textContent = "";
      render();
    } catch (error) {
      if (disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      status.textContent = `Could not read memory: ${message}`;
      retryButton.hidden = false;
    } finally {
      clearTimeout(stale);
      root.classList.remove("ram-panel--stale");
      loading = false;
    }
  }

  const stopTimer = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  const tick = (): void => {
    if (!opts.isVisible()) {
      stopTimer();
      return;
    }
    // Rebuilding the rows under a pressed pointer would swallow the click, and
    // under a text selection it would drop what is about to be copied.
    if (document.hidden || pressing || isSelecting()) return;
    void load();
  };

  const isSelecting = (): boolean => {
    const selection = document.getSelection();
    return selection !== null && !selection.isCollapsed && root.contains(selection.anchorNode);
  };

  const onPress = (): void => {
    pressing = true;
  };
  const onRelease = (): void => {
    pressing = false;
  };
  const onRefreshClick = (): void => {
    order = [];
    void load();
  };
  root.addEventListener("pointerdown", onPress);
  window.addEventListener("pointerup", onRelease);
  window.addEventListener("pointercancel", onRelease);
  refreshButton.addEventListener("click", onRefreshClick);
  retryButton.addEventListener("click", onRefreshClick);

  return {
    activate: () => {
      if (disposed || !opts.isVisible()) return;
      order = [];
      void load();
      timer ??= setInterval(tick, opts.refreshMs ?? REFRESH_MS);
    },
    refresh: () => load(),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      stopTimer();
      root.removeEventListener("pointerdown", onPress);
      window.removeEventListener("pointerup", onRelease);
      window.removeEventListener("pointercancel", onRelease);
      refreshButton.removeEventListener("click", onRefreshClick);
      retryButton.removeEventListener("click", onRefreshClick);
      host.replaceChildren();
    },
  };
}
