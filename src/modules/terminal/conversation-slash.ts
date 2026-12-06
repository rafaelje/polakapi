import type { ConversationAgent } from "./conversation-screen";

export interface SlashCommand {
  name: string;
  description: string;
  hint?: string;
  source?: string;
}

const CLAUDE: SlashCommand[] = [
  { name: "clear", description: "Start over with an empty conversation" },
  {
    name: "compact",
    description: "Summarize the conversation to free up context",
    hint: "[instructions]",
  },
  { name: "context", description: "Show how the context window is being used" },
  { name: "usage", description: "Show plan usage limits" },
  { name: "cost", description: "Show token usage and cost for this session" },
  { name: "model", description: "Choose the model" },
  { name: "init", description: "Create a CLAUDE.md guide for this project" },
  { name: "review", description: "Review a pull request" },
  { name: "security-review", description: "Review pending changes for security issues" },
  { name: "memory", description: "Edit Claude memory files" },
  { name: "mcp", description: "Manage MCP servers" },
  { name: "agents", description: "Manage subagents" },
  { name: "permissions", description: "Manage tool permission rules" },
  { name: "hooks", description: "Manage hooks for tool events" },
  { name: "plugin", description: "Manage plugins and marketplaces" },
  { name: "add-dir", description: "Add another working directory", hint: "<path>" },
  { name: "resume", description: "Resume an earlier conversation" },
  { name: "rewind", description: "Go back to an earlier point in the conversation" },
  { name: "export", description: "Export the conversation" },
  { name: "todos", description: "Show the current todo list" },
  { name: "status", description: "Show version, model and account" },
  { name: "config", description: "Open settings" },
  { name: "doctor", description: "Check the Claude Code installation" },
  { name: "help", description: "Show help and available commands" },
];

const CODEX: SlashCommand[] = [
  { name: "new", description: "Start a new chat in this session" },
  { name: "compact", description: "Summarize the conversation to free up context" },
  { name: "model", description: "Choose the model and reasoning effort" },
  { name: "approvals", description: "Choose what Codex can do without asking" },
  { name: "review", description: "Review your current changes" },
  { name: "diff", description: "Show the git diff, including untracked files" },
  { name: "init", description: "Create an AGENTS.md guide for this project" },
  { name: "mention", description: "Mention a file", hint: "<path>" },
  { name: "undo", description: "Undo the last turn's changes" },
  { name: "resume", description: "Resume an earlier conversation" },
  { name: "status", description: "Show session configuration and token usage" },
  { name: "mcp", description: "List configured MCP tools" },
];

export function builtInCommands(agent: ConversationAgent): SlashCommand[] {
  if (agent === "agy")
    return [
      { name: "help", description: "Show available commands and keybindings" },
      { name: "config", description: "Open Antigravity settings in Terminal" },
    ];
  return agent === "codex" ? CODEX : CLAUDE;
}

export function slashQuery(value: string, caret: number): string | null {
  const match = /^\/([^\s/]*)$/.exec(value.slice(0, caret));
  const next = value.charAt(caret);
  return match && (!next || /\s/.test(next)) ? match[1] : null;
}

export function filterCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const needle = query.toLowerCase();
  const rank = (command: SlashCommand) => {
    const name = command.name.toLowerCase();
    if (!needle) return 0;
    if (name.startsWith(needle)) return 1;
    if (name.split(/[:-]/).some((part) => part.startsWith(needle))) return 2;
    if (name.includes(needle)) return 3;
    if (needle.length > 2 && command.description.toLowerCase().includes(needle)) return 4;
    return 0;
  };
  return commands
    .map((command, index) => ({ command, index, score: rank(command) }))
    .filter((entry) => !needle || entry.score > 0)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.command);
}

let menus = 0;

export class SlashMenu {
  readonly el = document.createElement("div");
  private commands: SlashCommand[] = [];
  private shown: SlashCommand[] = [];
  private active = 0;
  private custom: SlashCommand[] = [];
  private loadedAt = 0;
  private readonly id = "conversation-slash-" + ++menus;

  constructor(
    private readonly input: HTMLTextAreaElement,
    private readonly agent: ConversationAgent,
    private readonly load: () => Promise<SlashCommand[]>,
    private readonly run: () => void,
  ) {
    this.el.className = "conversation-slash";
    this.el.id = this.id;
    this.el.setAttribute("role", "listbox");
    this.el.setAttribute("aria-label", "Commands");
    this.el.hidden = true;
    this.el.addEventListener("mousedown", (event) => event.preventDefault());
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", this.id);
    input.setAttribute("aria-expanded", "false");
    input.addEventListener("blur", () => this.close());
    input.addEventListener("click", () => this.update());
    input.addEventListener("input", () => this.update());
    input.addEventListener("keyup", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) this.update();
    });
  }

  get open(): boolean {
    return !this.el.hidden;
  }

  update(): void {
    const query = slashQuery(this.input.value, this.input.selectionStart ?? 0);
    if (query === null) return this.close();
    if (Date.now() - this.loadedAt > 30_000) {
      this.loadedAt = Date.now();
      void this.load()
        .then((custom) => {
          this.custom = custom;
          if (this.open) this.update();
        })
        .catch(() => {
          this.loadedAt = 0;
        });
    }
    this.commands = [...builtInCommands(this.agent), ...this.custom];
    const shown = filterCommands(this.commands, query).slice(0, 60);
    const same = shown.length === this.shown.length && shown.every((c, i) => c === this.shown[i]);
    this.shown = shown;
    if (!same) this.active = 0;
    this.render(query);
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
  }

  handleKey(event: KeyboardEvent): boolean {
    if (!this.open || event.isComposing) return false;
    const count = this.shown.length;
    if (event.key === "Escape") {
      this.close();
    } else if (event.key === "ArrowDown" && count) {
      this.move((this.active + 1) % count);
    } else if (event.key === "ArrowUp" && count) {
      this.move((this.active - 1 + count) % count);
    } else if ((event.key === "Tab" || event.key === "Enter") && !event.shiftKey && count) {
      this.choose(this.shown[this.active], event.key === "Enter");
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  private move(index: number): void {
    this.active = index;
    for (const [i, option] of [...this.el.children].entries()) {
      option.setAttribute("aria-selected", String(i === index));
      if (i === index) {
        this.input.setAttribute("aria-activedescendant", option.id);
        option.scrollIntoView({ block: "nearest" });
      }
    }
  }

  private choose(command: SlashCommand, submit: boolean): void {
    const rest = this.input.value.slice(this.input.selectionEnd ?? this.input.value.length);
    this.input.value = "/" + command.name + (rest.trimStart() ? " " + rest.trimStart() : " ");
    const caret = command.name.length + 2;
    this.input.setSelectionRange(caret, caret);
    this.close();
    this.input.dispatchEvent(new Event("input", { bubbles: true }));
    if (submit && !command.hint) this.run();
  }

  private render(query: string): void {
    this.el.replaceChildren();
    if (!this.shown.length) {
      const empty = document.createElement("div");
      empty.className = "conversation-slash-empty";
      empty.textContent = `No command matches “/${query}”`;
      this.el.append(empty);
    }
    this.shown.forEach((command, index) => {
      const option = document.createElement("div");
      option.className = "conversation-slash-option";
      option.id = this.id + "-" + index;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === this.active));
      const name = document.createElement("span");
      name.className = "conversation-slash-name";
      const at = query ? command.name.toLowerCase().indexOf(query.toLowerCase()) : -1;
      if (at >= 0) {
        const mark = document.createElement("mark");
        mark.textContent = command.name.slice(at, at + query.length);
        name.append("/" + command.name.slice(0, at), mark, command.name.slice(at + query.length));
      } else name.textContent = "/" + command.name;
      option.append(name);
      if (command.hint) {
        const hint = document.createElement("span");
        hint.className = "conversation-slash-hint";
        hint.textContent = command.hint;
        option.append(hint);
      }
      const description = document.createElement("span");
      description.className = "conversation-slash-description";
      description.textContent = command.description;
      option.append(description);
      if (command.source) {
        const source = document.createElement("span");
        source.className = "conversation-slash-source";
        source.textContent = command.source;
        option.append(source);
      }
      option.onmouseenter = () => this.move(index);
      option.onclick = () => this.choose(command, true);
      this.el.append(option);
    });
    this.el.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
    this.move(Math.min(this.active, Math.max(0, this.shown.length - 1)));
  }
}
