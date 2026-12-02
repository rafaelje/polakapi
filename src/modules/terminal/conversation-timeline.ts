import type { ConversationTurn } from "./conversation-screen";

function syncChildren(parent: HTMLElement, children: HTMLElement[]): boolean {
  let changed = false;
  let next = parent.firstElementChild;
  for (const child of children) {
    if (child !== next) {
      parent.insertBefore(child, next);
      changed = true;
    }
    next = child.nextElementSibling;
  }
  while (next) {
    const stale = next;
    next = next.nextElementSibling;
    stale.remove();
    changed = true;
  }
  return changed;
}

function sameTurn(a: ConversationTurn, b: ConversationTurn): boolean {
  return (
    a.role === b.role &&
    a.text === b.text &&
    a.detail === b.detail &&
    a.output === b.output &&
    a.callId === b.callId &&
    a.failed === b.failed &&
    a.commentary === b.commentary
  );
}

class ActivityGroup {
  readonly el = document.createElement("details");
  readonly items = document.createElement("div");
  private readonly summary = document.createElement("summary");
  private autoOpen = false;
  private manual = false;

  constructor() {
    this.el.className = "conversation-group";
    this.items.className = "conversation-steps";
    this.summary.addEventListener("click", () => {
      this.manual = true;
    });
    this.el.append(this.summary, this.items);
  }

  update(steps: ConversationTurn[], active: boolean): boolean {
    const tools = steps.filter((step) => step.role === "tool").length;
    const messages = steps.filter(
      (step) => step.role === "reasoning" || step.role === "assistant",
    ).length;
    const other = steps.length - tools - messages;
    const count = (n: number, label: string) => (n ? n + " " + label + (n === 1 ? "" : "s") : "");
    const label = [
      count(tools, "tool call"),
      count(messages, "message"),
      count(other, "activity item"),
    ]
      .filter(Boolean)
      .join(", ");
    let changed = false;
    if (this.summary.textContent !== label) {
      this.summary.textContent = label;
      changed = true;
    }
    if (this.el.open !== this.autoOpen) this.manual = true;
    if (!this.manual && this.el.open !== active) {
      this.el.open = active;
      this.autoOpen = active;
      changed = true;
    }
    return changed;
  }
}

export class ConversationTimeline {
  private entries: { turn: ConversationTurn; el: HTMLElement }[] = [];
  private groups = new Map<string, ActivityGroup>();
  private session: string | null = null;

  constructor(
    private readonly list: HTMLElement,
    private readonly render: (turn: ConversationTurn, existing?: HTMLElement) => HTMLElement,
  ) {}

  update(turns: ConversationTurn[], working: boolean, session: string | null): boolean {
    if (this.session !== session) {
      this.groups.clear();
      this.entries = [];
      this.session = session;
    }
    let changed = false;
    const entries = turns.map((turn, i) => {
      const previous = this.entries[i];
      if (previous && sameTurn(previous.turn, turn)) return previous;
      const existing =
        turn.role === "assistant" && previous?.turn.role === "assistant" ? previous.el : undefined;
      const el = this.render(turn, existing);
      if (
        previous?.turn.role === turn.role &&
        (turn.callId ? turn.callId === previous.turn.callId : previous.turn.text === turn.text)
      ) {
        const old = previous.el.querySelector("details");
        const current = el.querySelector("details");
        if (old && current) current.open = old.open;
      }
      changed = true;
      return { turn, el };
    });
    const top: HTMLElement[] = [];
    const groups = new Map<string, ActivityGroup>();
    const occurrences = new Map<string, number>();
    let i = 0;
    while (i < turns.length) {
      const prompt = turns[i].role === "user" ? turns[i].text : "";
      const occurrence = occurrences.get(prompt) ?? 0;
      occurrences.set(prompt, occurrence + 1);
      if (turns[i].role === "user") top.push(entries[i++].el);
      const start = i;
      while (i < turns.length && turns[i].role !== "user") i++;
      const last = turns[i - 1];
      const final = i > start && last.role === "assistant" && !last.commentary;
      const end = final ? i - 1 : i;
      const steps = turns.slice(start, end);
      if (steps.some((step) => step.role !== "assistant" || step.commentary)) {
        const key = occurrence + "\n" + prompt;
        const group = this.groups.get(key) ?? new ActivityGroup();
        changed = group.update(steps, i === turns.length && (working || !final)) || changed;
        changed =
          syncChildren(
            group.items,
            entries.slice(start, end).map((entry) => entry.el),
          ) || changed;
        groups.set(key, group);
        top.push(group.el);
      } else {
        top.push(...entries.slice(start, end).map((entry) => entry.el));
      }
      if (final) top.push(entries[end].el);
    }
    this.entries = entries;
    this.groups = groups;
    return syncChildren(this.list, top) || changed;
  }
}
