import { resolveProfile } from "../modules/terminal/cli-registry";
import { ProjectActivityTracker } from "../modules/terminal/project-activity";
import type { ProjectId } from "../modules/workspaces/state/types";

// Keeps one entry per live terminal and asks for an AI summary of what it is
// doing once its output settles. Calls are serialized and rate limited per
// terminal, an unchanged screen is never resent, and a failing summarizer
// (CLI missing, logged out) backs off instead of retrying every tick.

export interface TerminalSummaryItem {
  paneId: string;
  projectId: ProjectId;
  cliId: string;
  /** Fallback text before the first summary arrives. */
  label: string;
  summary: string | null;
  /** True while a summary for this terminal is being generated. */
  pending: boolean;
  /** True while the terminal is producing output (same rule as projects). */
  working: boolean;
  /** The terminal rang its bell and has not been looked at yet. */
  attention: boolean;
}

export interface LivePaneInfo {
  paneId: string;
  projectId: ProjectId;
  cliId?: string;
  index: number;
}

export interface TerminalSummariesDeps {
  livePanes(): LivePaneInfo[];
  readScreen(paneId: string, maxLines: number): string | null;
  summarize(terminal: string, screen: string): Promise<string>;
  now?: () => number;
}

export interface TerminalSummariesOptions {
  /** Quiet time after the last output before a terminal is summarized. */
  settleMs?: number;
  /** Minimum time between two summaries of the same terminal. */
  minIntervalMs?: number;
  /** Pause after a failed summary before trying any terminal again. */
  failureBackoffMs?: number;
  screenLines?: number;
}

interface Entry extends TerminalSummaryItem {
  index: number;
  lastOutputAt: number;
  lastRunAt: number;
  lastScreen: string | null;
  dirty: boolean;
}

const CLI_DESCRIPTIONS: Record<string, string> = {
  shell: "an interactive shell",
  claude: "the Claude Code agent CLI",
  codex: "the OpenAI Codex agent CLI",
  cursor: "the Cursor agent CLI",
  gemini: "the Gemini CLI agent",
  opencode: "the OpenCode agent CLI",
};

export function terminalLabel(cliId: string): string {
  return cliId === "shell" ? "Local terminal" : resolveProfile(cliId).label;
}

export class TerminalSummaries {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(projectId: ProjectId) => void>();
  private readonly now: () => number;
  private readonly settleMs: number;
  private readonly minIntervalMs: number;
  private readonly failureBackoffMs: number;
  private readonly screenLines: number;
  private enabled = true;
  private inFlight = false;
  private blockedUntil = 0;
  // Reuses the project tracker keyed by pane id, so a terminal only counts as
  // working after confirmed output bursts, never on a single keystroke echo.
  private readonly activity: ProjectActivityTracker;

  constructor(
    private readonly deps: TerminalSummariesDeps,
    opts: TerminalSummariesOptions = {},
  ) {
    this.now = deps.now ?? Date.now;
    this.settleMs = opts.settleMs ?? 4_000;
    this.minIntervalMs = opts.minIntervalMs ?? 120_000;
    this.failureBackoffMs = opts.failureBackoffMs ?? 10 * 60_000;
    this.screenLines = opts.screenLines ?? 120;
    this.activity = new ProjectActivityTracker({
      getLiveCount: (paneId) => (this.entries.has(paneId) ? 1 : 0),
      onChange: (paneId, state) => {
        const entry = this.entries.get(paneId);
        if (!entry || entry.working === (state === "working")) return;
        entry.working = state === "working";
        this.emit(entry.projectId);
      },
    });
  }

  on(listener: (projectId: ProjectId) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  itemsFor(projectId: ProjectId): TerminalSummaryItem[] {
    return [...this.entries.values()]
      .filter((entry) => entry.projectId === projectId)
      .sort((a, b) => a.index - b.index)
      .map(({ paneId, cliId, label, summary, pending, working, attention }) => ({
        paneId,
        projectId,
        cliId,
        label,
        summary: this.enabled ? summary : null,
        pending: this.enabled && pending,
        working,
        attention,
      }));
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    const projects = new Set([...this.entries.values()].map((entry) => entry.projectId));
    for (const projectId of projects) this.emit(projectId);
  }

  /** Reconciles entries with the live terminals (opened, closed, respawned). */
  sync(): void {
    const changed = new Set<ProjectId>();
    const live = new Set<string>();
    for (const pane of this.deps.livePanes()) {
      live.add(pane.paneId);
      const cliId = pane.cliId ?? "shell";
      const existing = this.entries.get(pane.paneId);
      if (existing && existing.cliId === cliId && existing.projectId === pane.projectId) {
        if (existing.index !== pane.index) {
          existing.index = pane.index;
          changed.add(pane.projectId);
        }
        continue;
      }
      if (existing) changed.add(existing.projectId);
      this.entries.set(pane.paneId, {
        paneId: pane.paneId,
        projectId: pane.projectId,
        cliId,
        label: terminalLabel(cliId),
        summary: null,
        pending: false,
        working: existing?.working ?? false,
        attention: existing?.attention ?? false,
        index: pane.index,
        lastOutputAt: this.now(),
        lastRunAt: 0,
        lastScreen: null,
        dirty: true,
      });
      changed.add(pane.projectId);
    }
    for (const [paneId, entry] of this.entries) {
      if (live.has(paneId)) continue;
      this.entries.delete(paneId);
      this.activity.delete(paneId as ProjectId);
      changed.add(entry.projectId);
    }
    for (const projectId of changed) this.emit(projectId);
  }

  noteOutput(paneId: string): void {
    const entry = this.entries.get(paneId);
    if (!entry) return;
    entry.lastOutputAt = this.now();
    entry.dirty = true;
    this.activity.record(paneId as ProjectId, paneId);
  }

  setAttention(paneId: string, attention: boolean): void {
    const entry = this.entries.get(paneId);
    if (!entry || entry.attention === attention) return;
    entry.attention = attention;
    this.emit(entry.projectId);
  }

  dispose(): void {
    this.activity.dispose();
    this.listeners.clear();
  }

  /** Starts at most one summary; call it periodically. */
  async tick(): Promise<void> {
    if (!this.enabled || this.inFlight) return;
    const now = this.now();
    if (now < this.blockedUntil) return;
    const due = [...this.entries.values()]
      .filter(
        (entry) =>
          entry.dirty &&
          now - entry.lastOutputAt >= this.settleMs &&
          (entry.lastRunAt === 0 || now - entry.lastRunAt >= this.minIntervalMs),
      )
      .sort((a, b) => a.lastRunAt - b.lastRunAt)[0];
    if (due) await this.run(due);
  }

  private async run(entry: Entry): Promise<void> {
    entry.dirty = false;
    const screen = this.deps.readScreen(entry.paneId, this.screenLines)?.trim() ?? "";
    if (!screen || screen === entry.lastScreen) return;
    this.inFlight = true;
    entry.pending = true;
    entry.lastRunAt = this.now();
    this.emit(entry.projectId);
    try {
      const summary = await this.deps.summarize(
        CLI_DESCRIPTIONS[entry.cliId] ?? entry.label,
        screen,
      );
      entry.lastScreen = screen;
      if (this.entries.get(entry.paneId) === entry) entry.summary = summary;
    } catch (error) {
      this.blockedUntil = this.now() + this.failureBackoffMs;
      entry.dirty = true;
      console.warn("Terminal summary failed", error);
    } finally {
      entry.pending = false;
      this.inFlight = false;
      if (this.entries.get(entry.paneId) === entry) this.emit(entry.projectId);
    }
  }

  private emit(projectId: ProjectId): void {
    for (const listener of this.listeners) {
      try {
        listener(projectId);
      } catch (error) {
        console.error("TerminalSummaries listener threw", error);
      }
    }
  }
}
