import { invoke } from "../../shared/tauri/invoke";
import type { ConversationTurn } from "./conversation-screen";

interface Cursor {
  sessionId: string;
  offset: number;
}
interface Page {
  cursor: Cursor;
  reset: boolean;
  more: boolean;
  turns: ConversationTurn[];
}

export class ClaudeConversationHistory {
  turns: ConversationTurn[] = [];
  private cursor: Cursor | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private reading = false;

  constructor(
    private readonly ptyId: string,
    private readonly changed: () => void,
    private readonly isMounted: () => boolean,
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
      const page = await invoke<Page | null>(
        "claude_conversation",
        { ptyId: this.ptyId, cursor: this.cursor },
        { toastOnError: false },
      );
      if (page) {
        this.cursor = page.cursor;
        if (page.reset || page.turns.length)
          this.turns = page.reset ? page.turns : this.turns.concat(page.turns);
        more = page.more;
        if (this.active && (page.reset || page.turns.length)) this.changed();
      } else if (this.cursor) {
        this.cursor = null;
        this.turns = [];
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

function lastUser(turns: ConversationTurn[], matches: (text: string) => boolean): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "user" && matches(turns[i].text)) return i;
  }
  return -1;
}

export function withLiveTurns(
  saved: ConversationTurn[],
  live: ConversationTurn[],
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
  const liveAnswer = live.slice(anchor + 1, next);
  const savedAnswers = saved.length - user - 1;
  return saved.concat(liveAnswer.slice(savedAnswers), live.slice(next));
}
