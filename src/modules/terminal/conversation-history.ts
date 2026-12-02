import { invoke } from "../../shared/tauri/invoke";
import type { ConversationTurn } from "./conversation-screen";
import type { ConversationSettings } from "./conversation-settings";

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
}

export class ConversationHistory {
  private saved: ConversationTurn[] = [];
  private sourceTitle: string | null = null;

  private metadata: ConversationSettings = {};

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
    if (active) void this.poll();
  }

  private async poll(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    let more = false;
    try {
      if (!this.isMounted()) return;
      const title = this.codexTitle?.() ?? null;
      if (title !== this.sourceTitle) {
        this.sourceTitle = title;
        this.cursor = null;
        this.saved = [];
        this.metadata = {};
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
        const hasSettings = !!page.settings && Object.keys(page.settings).length > 0;
        if (page.reset || hasSettings)
          this.metadata = { ...(page.reset ? {} : this.metadata), ...page.settings };
        if (page.reset || page.turns.length)
          this.saved = appendConversationEvents(page.reset ? [] : this.saved, page.turns);
        more = page.more;
        if (this.active && (page.reset || page.turns.length || hasSettings)) this.changed();
      } else if (this.cursor) {
        this.cursor = null;
        this.saved = [];
        this.metadata = {};
        if (this.active) this.changed();
      }
    } catch {
      // A transferring or closed pane can disappear during the read.
    } finally {
      this.reading = false;
      if (this.active) this.timer = setTimeout(() => void this.poll(), more ? 0 : 1200);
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

export function withLiveTurns(
  saved: ConversationTurn[],
  live: ConversationTurn[],
  structuredClaude = false,
): ConversationTurn[] {
  if (!saved.length) return live;
  const user = lastUser(saved, () => true);
  if (user < 0) return saved;
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const lastPrompt = normalize(saved[user].text);
  const anchor = lastUser(live, (text) => normalize(text) === lastPrompt);
  if (anchor < 0) return saved;
  const liveNext = live.findIndex((turn, i) => i > anchor && turn.role === "user");
  const next = liveNext < 0 ? live.length : liveNext;
  const recorded = saved.slice(user + 1);
  if (structuredClaude && recorded.length) return saved.concat(live.slice(next));
  const hasActivity = recorded.some((turn) => turn.role === "tool" || turn.role === "reasoning");
  const pending = live
    .slice(anchor + 1, next)
    .filter((turn) => !hasActivity || turn.role !== "activity");
  const merged = saved.slice(0, user + 1);
  for (const entry of recorded) {
    const index = pending.findIndex((turn) => sameEvent(entry, turn));
    if (index >= 0) {
      merged.push(...pending.splice(0, index));
      pending.shift();
    }
    merged.push(entry);
  }
  return merged.concat(pending, live.slice(next));
}

function sameEvent(saved: ConversationTurn, live: ConversationTurn): boolean {
  if (saved.role !== live.role) return false;
  if (saved.role === "assistant" || saved.role === "reasoning") {
    const plain = (s: string) =>
      s
        .replace(/[*_`#]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    const a = plain(live.text),
      b = plain(saved.text);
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
