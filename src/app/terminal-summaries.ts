import { resolveProfile } from "../modules/terminal/cli-registry";
import { ProjectActivityTracker } from "../modules/terminal/project-activity";
import type { ProjectId } from "../modules/workspaces/state/types";
import { quickSummary } from "./quick-summary";
import { conversationText } from "./terminal-screen";

// Keeps one entry per live terminal and a summary of what it is doing, shown
// fast and refined over time:
//   1. right away, a local label read off the screen (last prompt or command);
//   2. an AI summary once output pauses, or after `maxWaitMs` of non-stop
//      output so long sessions do not wait until they finish;
//   3. AI refinements while the terminal keeps working, spaced out by
//      `refineIntervalsMs` and then `minIntervalMs`.
// A new request (a new prompt to an agent, a new shell command) is a topic
// change: the title switches to it at once and the schedule starts over, held
// back only by `topicChangeGapMs` so a busy shell cannot flood the summarizer.
// AI calls are serialized, an unchanged screen is never resent, and a failing
// summarizer (CLI missing, logged out) backs off instead of retrying.

export interface TerminalSummaryItem {
  paneId: string;
  projectId: ProjectId;
  cliId: string;
  /** Fallback text before the first summary arrives. */
  label: string;
  summary: string | null;
  /** The summary is the instant local label, not the AI one yet. */
  provisional: boolean;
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

export interface SummaryRequest {
  paneId: string;
  /** What runs in the terminal, e.g. "the Claude Code agent CLI". */
  terminal: string;
  screen: string;
  /** The user's last prompt or command read off the screen, if any. */
  latestRequest: string | null;
}

export interface TerminalSummariesDeps {
  livePanes(): LivePaneInfo[];
  readScreen(paneId: string, maxLines: number): string | null;
  summarize(request: SummaryRequest): Promise<string>;
  now?: () => number;
}

export interface TerminalSummariesOptions {
  /** Quiet time after the last output before a terminal is summarized. */
  settleMs?: number;
  /** Longest a terminal with non-stop output waits for its next summary. */
  maxWaitMs?: number;
  /** Gaps before the first refinements of a busy terminal. */
  refineIntervalsMs?: readonly number[];
  /** Minimum time between two summaries once the refinements are used up. */
  minIntervalMs?: number;
  /** Minimum time between two local labels of the same terminal. */
  quickIntervalMs?: number;
  /** Shortest gap between two AI summaries when the topic changes. */
  topicChangeGapMs?: number;
  /** Pause after a failed summary before trying any terminal again. */
  failureBackoffMs?: number;
  screenLines?: number;
}

interface Entry extends Omit<TerminalSummaryItem, "provisional"> {
  index: number;
  quick: string | null;
  lastOutputAt: number;
  /** When the output started that the next summary has to cover. */
  dirtySince: number;
  lastRunAt: number;
  runs: number;
  lastScreen: string | null;
  dirty: boolean;
  quickDirty: boolean;
  lastQuickAt: number;
}

const CLI_DESCRIPTIONS: Record<string, string> = {
  shell: "an interactive shell",
  claude: "the Claude Code agent CLI",
  codex: "the OpenAI Codex agent CLI",
  cursor: "the Cursor agent CLI",
  agy: "the Antigravity CLI agent",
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
  private readonly maxWaitMs: number;
  private readonly refineIntervalsMs: readonly number[];
  private readonly minIntervalMs: number;
  private readonly quickIntervalMs: number;
  private readonly topicChangeGapMs: number;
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
    this.maxWaitMs = opts.maxWaitMs ?? 8_000;
    this.refineIntervalsMs = opts.refineIntervalsMs ?? [30_000, 60_000];
    this.minIntervalMs = opts.minIntervalMs ?? 120_000;
    this.quickIntervalMs = opts.quickIntervalMs ?? 1_000;
    this.topicChangeGapMs = opts.topicChangeGapMs ?? 15_000;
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
      .map(({ paneId, cliId, label, summary, quick, pending, working, attention }) => ({
        paneId,
        projectId,
        cliId: resolveProfile(cliId).codeModeFor ?? cliId,
        label,
        summary: this.enabled ? (summary ?? quick) : null,
        provisional: this.enabled && summary === null && quick !== null,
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
        quick: null,
        pending: false,
        working: existing?.working ?? false,
        attention: existing?.attention ?? false,
        index: pane.index,
        lastOutputAt: this.now(),
        dirtySince: this.now(),
        lastRunAt: 0,
        runs: 0,
        lastScreen: null,
        dirty: true,
        quickDirty: true,
        lastQuickAt: 0,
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
    const now = this.now();
    if (!entry.dirty) entry.dirtySince = now;
    entry.lastOutputAt = now;
    entry.dirty = true;
    entry.quickDirty = true;
    this.activity.record(paneId as ProjectId, paneId);
  }

  /** The current summary of one terminal (AI, else the instant label). */
  summaryFor(paneId: string): string | null {
    const entry = this.entries.get(paneId);
    return this.enabled && entry ? (entry.summary ?? entry.quick) : null;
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

  /** Refreshes instant labels and starts at most one AI summary; call it periodically. */
  async tick(): Promise<void> {
    if (!this.enabled) return;
    const now = this.now();
    this.refreshQuickLabels(now);
    if (this.inFlight || now < this.blockedUntil) return;
    const due = [...this.entries.values()]
      .filter(
        (entry) =>
          entry.dirty &&
          (now - entry.lastOutputAt >= this.settleMs || now - entry.dirtySince >= this.maxWaitMs) &&
          now - entry.lastRunAt >= this.intervalAfter(entry),
      )
      .sort((a, b) => a.lastRunAt - b.lastRunAt)[0];
    if (due) await this.run(due);
  }

  private intervalAfter(entry: Entry): number {
    if (entry.runs === 0) return entry.lastRunAt === 0 ? 0 : this.topicChangeGapMs;
    return Math.min(
      this.refineIntervalsMs[entry.runs - 1] ?? this.minIntervalMs,
      this.minIntervalMs,
    );
  }

  /**
   * Reads the user's latest request off each terminal that had output. A new
   * one replaces the title right away and restarts the summary schedule.
   */
  private refreshQuickLabels(now: number): void {
    for (const entry of this.entries.values()) {
      if (!entry.quickDirty || now - entry.lastQuickAt < this.quickIntervalMs) continue;
      entry.quickDirty = false;
      entry.lastQuickAt = now;
      const screen = this.deps.readScreen(entry.paneId, 60);
      const quick = screen ? quickSummary(entry.cliId, conversationText(screen)) : null;
      if (quick === null || quick === entry.quick) continue;
      const topicChanged = entry.quick !== null;
      entry.quick = quick;
      if (topicChanged) {
        entry.summary = null;
        entry.runs = 0;
        entry.dirty = true;
        entry.dirtySince = now;
      }
      this.emit(entry.projectId);
    }
  }

  private async run(entry: Entry): Promise<void> {
    entry.dirty = false;
    // Unsent input (drafts, placeholders, suggested prompts) is not the request.
    const screen = conversationText(
      this.deps.readScreen(entry.paneId, this.screenLines) ?? "",
    ).trim();
    if (!screen || screen === entry.lastScreen) return;
    this.inFlight = true;
    entry.pending = true;
    entry.lastRunAt = this.now();
    entry.runs += 1;
    this.emit(entry.projectId);
    try {
      const summary = await this.deps.summarize({
        paneId: entry.paneId,
        terminal: CLI_DESCRIPTIONS[entry.cliId] ?? entry.label,
        screen,
        latestRequest: quickSummary(entry.cliId, screen),
      });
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
