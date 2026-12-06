import { invoke } from "../../shared/tauri/invoke";
import type { ConversationTurn } from "./conversation-screen";
import type { ConversationSettings } from "./conversation-settings";
import type { ContextUsage } from "./conversation-context";

interface Cursor {
  sessionId: string;
  offset: number;
}
interface Page {
  cursor: Cursor;
  reset: boolean;
  more: boolean;
  turns: ConversationTurn[];
  settings?: ConversationSettings;
  context?: ContextUsage;
}

export class ConversationHistory {
  private saved: ConversationTurn[] = [];
  private sourceTitle: string | null = null;

  private metadata: ConversationSettings = {};
  private usage: ContextUsage | null = null;

  get context(): ContextUsage | null {
    return this.codexTitle && this.codexTitle() !== this.sourceTitle ? null : this.usage;
  }

  get sessionKey(): string | null {
    return this.codexTitle ? this.codexTitle() : (this.cursor?.sessionId ?? null);
  }

  get settings(): ConversationSettings {
    return this.codexTitle && this.codexTitle() !== this.sourceTitle ? {} : this.metadata;
  }

  get turns(): ConversationTurn[] {
    return this.codexTitle && this.codexTitle() !== this.sourceTitle ? [] : this.saved;
  }
  private cursor: Cursor | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private lastRead = 0;
  private nextRead = 0;
  private active = false;
  private reading = false;

  constructor(
    private readonly ptyId: string,
    private readonly changed: () => void,
    private readonly isMounted: () => boolean,
    private readonly codexTitle?: () => string | null,
  ) {}

  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (active) void this.poll();
  }

  outputChanged(): void {
    if (!this.active || !this.timer || !this.isMounted()) return;
    const due = Math.max(Date.now(), this.lastRead + 300);
    if (due < this.nextRead) this.schedule(due);
  }

  private schedule(due: number): void {
    clearTimeout(this.timer);
    this.nextRead = due;
    this.timer = setTimeout(() => void this.poll(), Math.max(0, due - Date.now()));
  }

  private async poll(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    this.timer = undefined;
    this.lastRead = Date.now();
    let more = false;
    try {
      if (!this.isMounted()) return;
      const title = this.codexTitle?.() ?? null;
      if (title !== this.sourceTitle) {
        const hadSession = this.cursor !== null;
        this.sourceTitle = title;
        this.cursor = null;
        this.saved = [];
        this.metadata = {};
        this.usage = null;
        if (hadSession && this.active) this.changed();
      }
      if (this.codexTitle && !title) return;
      const page = await invoke<Page | null>(
        "agent_conversation",
        { ptyId: this.ptyId, cursor: this.cursor, codexTitle: title },
        { toastOnError: false },
      );
      if ((this.codexTitle?.() ?? null) !== title) return;
      if (page) {
        this.cursor = page.cursor;
        if (page.reset || page.context) this.usage = page.context ?? null;
        const hasSettings = !!page.settings && Object.keys(page.settings).length > 0;
        if (page.reset || hasSettings)
          this.metadata = { ...(page.reset ? {} : this.metadata), ...page.settings };
        if (page.reset || page.turns.length)
          this.saved = appendConversationEvents(page.reset ? [] : this.saved, page.turns);
        more = page.more;
        if (this.active && (page.reset || page.turns.length || hasSettings || page.context))
          this.changed();
      } else if (this.cursor) {
        this.cursor = null;
        this.saved = [];
        this.metadata = {};
        this.usage = null;
        if (this.active) this.changed();
      }
    } catch {
      // A transferring or closed pane can disappear during the read.
    } finally {
      this.reading = false;
      if (this.active) this.schedule(Date.now() + (more ? 0 : 1200));
    }
  }
}

export function appendConversationEvents(
  saved: ConversationTurn[],
  events: ConversationTurn[],
): ConversationTurn[] {
  const turns = saved.slice();
  const calls = new Map<string, number>();
  turns.forEach((turn, i) => {
    if (turn.role === "tool" && turn.callId) calls.set(turn.callId, i);
  });
  for (const event of events) {
    const index = event.callId ? calls.get(event.callId) : undefined;
    if (event.role === "tool-result" && index !== undefined) {
      turns[index] = { ...turns[index], output: event.text, failed: event.failed };
    } else {
      if (event.role === "tool" && event.callId) calls.set(event.callId, turns.length);
      turns.push(event);
    }
  }
  return turns;
}

function lastUser(turns: ConversationTurn[], matches: (text: string) => boolean): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "user" && matches(turns[i].text)) return i;
  }
  return -1;
}

const IMAGE_SOURCE = /\[Image: source: [^\]\n]*\]/g;
const SHOWN_AS = /\[(?:Pasted text #\d+[^\]\n]*|Image #\d+)\]/;

type PromptMatch = "exact" | "placeholder" | false;

function inOrder(parts: string[], target: string): boolean {
  const head = parts[0] ?? "";
  const tail = parts.length > 1 ? (parts[parts.length - 1] ?? "") : "";
  if (!target.startsWith(head) || !target.endsWith(tail)) return false;
  const stop = target.length - tail.length;
  if (stop < head.length) return false;
  let from = head.length;
  for (const part of parts.slice(1, -1)) {
    const at = target.indexOf(part, from);
    if (at < 0 || at + part.length > stop) return false;
    from = at + part.length;
  }
  return true;
}

function samePrompt(saved: string): (live: string) => PromptMatch {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const target = normalize(saved.replace(IMAGE_SOURCE, ""));
  const lines = saved.replace(IMAGE_SOURCE, "").trim().split("\n").length;
  return (live) => {
    const shown = normalize(live);
    if (shown === target) return "exact";
    const tokens = [...shown.matchAll(new RegExp(SHOWN_AS.source, "g"))].map((m) => m[0]);
    if (!tokens.length) return false;
    for (const token of tokens) {
      const pasted = /^\[Pasted text #\d+ \+(\d+) lines?\]$/.exec(token);
      if (pasted ? lines < Number(pasted[1]) : !target.includes(token)) return false;
    }
    const parts = shown.split(new RegExp(SHOWN_AS.source, "g"));
    if (!inOrder(parts, target)) return false;
    return "placeholder";
  };
}

function liveAnchor(
  saved: ConversationTurn[],
  user: number,
  live: ConversationTurn[],
  matches: (text: string) => PromptMatch,
): number {
  const before = saved[user - 1];
  const reply = saved.slice(user + 1).find((turn) => turn.role !== "activity");
  let anchor = -1;
  let top = 0;
  let end = live.length;
  for (let i = live.length - 1; i >= 0; i--) {
    const turn = live[i];
    if (turn.role !== "user") continue;
    const match = matches(turn.text);
    const score = !match
      ? 0
      : (before && i > 0 && sameEvent(before, live[i - 1]) ? 2 : 0) +
        (reply && live.slice(i + 1, end).some((later) => sameEvent(reply, later)) ? 1 : 0);
    const literal = turn.text.replace(new RegExp(SHOWN_AS.source, "g"), "").trim();
    if (match && (match === "exact" || literal || score > 0)) {
      if (anchor < 0 || score >= top) {
        if (anchor < 0 || score > 0) anchor = i;
        top = Math.max(top, score);
      }
    }
    end = i;
  }
  return anchor;
}

export function withLiveTurns(
  saved: ConversationTurn[],
  live: ConversationTurn[],
  structuredClaude = false,
): ConversationTurn[] {
  if (!saved.length) return live;
  const user = lastUser(saved, () => true);
  if (user < 0) return saved;
  const anchor = liveAnchor(saved, user, live, samePrompt(saved[user].text));
  if (anchor < 0) {
    const first = live.findIndex((turn) => turn.role === "user");
    return first < 0 ? saved : saved.concat(live.slice(first));
  }
  const liveNext = live.findIndex((turn, i) => i > anchor && turn.role === "user");
  const next = liveNext < 0 ? live.length : liveNext;
  const recorded = saved.slice(user + 1);
  const current = live.slice(anchor + 1, next);
  const later = live.slice(next);
  const last = recorded[recorded.length - 1];
  if (structuredClaude && last) {
    const reply = current[current.length - 1];
    if (reply?.role !== "assistant") return saved.concat(later);
    if (last.role === "assistant" && sameEvent(last, reply))
      return saved.slice(0, -1).concat(preferLongerReply(last, reply), later);
    const previous = current.slice(0, -1);
    const followsLast = previous.some((turn) => sameEvent(last, turn));
    if (
      followsLast ||
      (last.role !== "assistant" && !recorded.some((turn) => sameEvent(turn, reply)))
    )
      return saved.concat(reply, later);
    return saved.concat(later);
  }
  const hasActivity = recorded.some((turn) => turn.role === "tool" || turn.role === "reasoning");
  const pending = current.filter((turn) => !hasActivity || turn.role !== "activity");
  const merged = saved.slice(0, user + 1);
  let matchedLast = false;
  for (const entry of recorded) {
    const index = pending.findIndex((turn) => sameEvent(entry, turn));
    if (index >= 0) {
      matchedLast = entry === last;
      merged.push(...pending.splice(0, index));
      const match = pending.shift()!;
      merged.push(
        entry === last && entry.role === "assistant" ? preferLongerReply(entry, match) : entry,
      );
    } else {
      merged.push(entry);
    }
  }
  return last?.role === "assistant" && !last.commentary && !matchedLast
    ? merged.concat(later)
    : merged.concat(pending, later);
}

function plainReply(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function preferLongerReply(saved: ConversationTurn, live: ConversationTurn): ConversationTurn {
  return live.text.length > saved.text.length && live.text.startsWith(saved.text)
    ? { ...saved, text: live.text }
    : saved;
}

function sameEvent(saved: ConversationTurn, live: ConversationTurn): boolean {
  if (saved.role !== live.role) return false;
  if (saved.role === "assistant" || saved.role === "reasoning") {
    const a = plainReply(live.text),
      b = plainReply(saved.text);
    if (!a || !b) return live.text.trim() === saved.text.trim();
    return a.startsWith(b) || b.startsWith(a);
  }
  if (saved.role === "tool") {
    const name = saved.text.toLowerCase();
    return (
      live.text === saved.text ||
      live.text.toLowerCase().startsWith(name + "(") ||
      (name === "exec_command" && /^(Explored|Ran |Running )/.test(live.text)) ||
      live.text.startsWith("Called " + saved.text)
    );
  }
  return saved.text === live.text;
}
