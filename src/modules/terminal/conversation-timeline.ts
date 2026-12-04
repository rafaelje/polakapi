import { fillHeading, svgIcon, toolHeading, toolKind } from "./conversation-activity";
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

class CommandRun {
  readonly el = document.createElement("details");
  readonly items = document.createElement("div");
  private readonly summary = document.createElement("summary");
  private signature = "";

  constructor() {
    this.el.className = "conversation-activity conversation-run activity-command";
    this.summary.className = "conversation-activity-heading";
    this.items.className = "conversation-run-items";
    this.el.append(this.summary, this.items);
  }

  update(steps: ConversationTurn[], elements: HTMLElement[]): boolean {
    const headings = steps.map(toolHeading);
    const last = headings[headings.length - 1];
    const parts = {
      icon: "command" as const,
      verb: steps.length + " commands",
      target: last.target,
      code: last.code,
      running: headings.some((heading) => heading.running),
      failed: headings.some((heading) => heading.failed),
    };
    const signature = JSON.stringify(parts);
    let changed = false;
    if (signature !== this.signature) {
      this.signature = signature;
      fillHeading(this.summary, parts, true);
      changed = true;
    }
    return syncChildren(this.items, elements) || changed;
  }
}

class ActivityGroup {
  readonly el = document.createElement("details");
  readonly items = document.createElement("div");
  private readonly summary = document.createElement("summary");
  private readonly label = document.createElement("span");
  private runs = new Map<number, CommandRun>();
  private autoOpen = false;
  private manual = false;

  constructor() {
    this.el.className = "conversation-group";
    this.items.className = "conversation-steps";
    this.summary.addEventListener("click", () => {
      this.manual = true;
    });
    this.summary.append(svgIcon("chevron", "conversation-group-chevron"), this.label);
    this.el.append(this.summary, this.items);
  }

  noteManual(): void {
    if (this.el.open !== this.autoOpen) this.manual = true;
  }

  update(steps: ConversationTurn[], elements: HTMLElement[], active: boolean): boolean {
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
    if (this.label.textContent !== label) {
      this.label.textContent = label;
      changed = true;
    }
    if (this.el.classList.contains("is-live") !== active) {
      this.el.classList.toggle("is-live", active);
      changed = true;
    }
    this.noteManual();
    if (!this.manual && this.el.open !== active) {
      this.el.open = active;
      this.autoOpen = active;
      changed = true;
    }
    const children: HTMLElement[] = [];
    const runs = new Map<number, CommandRun>();
    let i = 0;
    while (i < steps.length) {
      let end = i;
      while (end < steps.length && toolKind(steps[end]) === "command") end++;
      if (end - i < 2) {
        children.push(elements[i++]);
        continue;
      }
      const run = this.runs.get(i) ?? new CommandRun();
      changed = run.update(steps.slice(i, end), elements.slice(i, end)) || changed;
      runs.set(i, run);
      children.push(run.el);
      i = end;
    }
    this.runs = runs;
    return syncChildren(this.items, children) || changed;
  }
}

export class ConversationTimeline {
  private entries: { turn: ConversationTurn; el: HTMLElement }[] = [];
  private groups = new Map<string, ActivityGroup>();
  private session: string | null = null;
  private working = false;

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
    if (
      working === this.working &&
      turns.length === this.entries.length &&
      turns.every((turn, i) => sameTurn(this.entries[i].turn, turn))
    ) {
      for (const group of this.groups.values()) group.noteManual();
      return false;
    }
    this.working = working;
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
        changed =
          group.update(
            steps,
            entries.slice(start, end).map((entry) => entry.el),
            i === turns.length && (working || !final),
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
