import type { ConversationAgent } from "./conversation-screen";

export interface ConversationSettings {
  model?: string;
  effort?: string;
  access?: string;
}

const accessLabels: Record<string, string> = {
  "danger-full-access": "Full access",
  "read-only": "Read only",
  "workspace-write": "Workspace write",
  ":workspace": "Workspace write",
  ":read-only": "Read only",
  "external-sandbox": "External sandbox",
  managed: "Managed access",
  "cli-default": "CLI default",
  ":danger-full-access": "Full access",
  default: "Ask permissions",
  acceptEdits: "Accept edits",
  bypassPermissions: "Bypass permissions",
  dontAsk: "Don’t ask",
  plan: "Plan mode",
  auto: "Auto mode",
};

const effortLevels = "none|minimal|low|medium|high|xhigh|max|ultra|default|auto";
const codexModel = new RegExp(
  "^\\s*((?:gpt-|[oO]\\d(?:-|\\b))[a-zA-Z0-9._-]*)(?:\\s+(" + effortLevels + "))?\\s*(?:[·│]|$)",
  "i",
);
const claudeModel = /\b((?:Opus|Sonnet|Haiku)\s+[\d.]+(?:\s*\[1m\])?)/i;
const claudeEffort = new RegExp("(?:/|\\bwith\\s+)(" + effortLevels + ")\\b", "i");

export function codexTitleSettings(title: string | null): {
  id: string | null;
  settings: ConversationSettings;
} {
  const parts = (title ?? "").split(" | ");
  const id = /^[0-9a-f]{8}-[0-9a-f-]{15,28}(?:\.\.\.|…)?$/i.test(parts[0]) ? parts.shift()! : null;
  const [model, effort] = parts;
  const settings =
    model && /^[\w.-]+$/.test(model) && effortLevels.split("|").includes(effort)
      ? { model, effort }
      : {};
  return { id, settings };
}

function fromClaudeLabel(text: string): ConversationSettings {
  const model = claudeModel.exec(text)?.[1];
  const effort = claudeEffort.exec(text)?.[1]?.toLowerCase();
  return { ...(model && { model }), ...(effort && { effort }) };
}

export function bannerSettings(agent: ConversationAgent, lines: string[]): ConversationSettings {
  if (agent === "claude") {
    const header = lines.findIndex((s) => /[▛█].*Claude Code\b/.test(s));
    if (header >= 0 && /^[\s▝▜█▀]+/.test(lines[header + 1] ?? ""))
      return fromClaudeLabel(lines[header + 1] ?? "");
  } else {
    const header = lines.findIndex((s) => />_ OpenAI Codex\b/.test(s));
    if (header >= 0) {
      for (const row of lines.slice(header + 1, header + 5)) {
        const match = /^\s*│\s*model:\s+(\S+)(?:\s+(\w+))?/i.exec(row);
        if (match) {
          const effort = match[2]?.toLowerCase();
          return {
            model: match[1],
            ...(effort && effortLevels.split("|").includes(effort) && { effort }),
          };
        }
      }
    }
  }
  return {};
}

export function footerSettings(agent: ConversationAgent, lines: string[]): ConversationSettings {
  const result: ConversationSettings = {};
  for (const line of lines) {
    if (agent === "codex") {
      const match = codexModel.exec(line);
      const permissions =
        /(?:^|[·│])\s*(?:permissions|sandbox):\s*(full access|danger-full-access|read only|read-only|workspace write|workspace-write)\s*(?:[·│]|$)/i.exec(
          line,
        );
      if (permissions) {
        const value = permissions[1].toLowerCase().replace(" ", "-");
        result.access = value === "full-access" ? "danger-full-access" : value;
      }
      if (match) {
        const mode = line.split(/[·│]/)[1]?.trim().toLowerCase();
        const access: Record<string, string> = {
          "read only": "read-only",
          "read-only": "read-only",
          "workspace write": "workspace-write",
          "workspace-write": "workspace-write",
          "full access": "danger-full-access",
          "default permissions": "cli-default",
        };
        if (mode && access[mode]) result.access = access[mode];
        result.model = match[1];
        if (match[2]) result.effort = match[2].toLowerCase();
      }
    } else {
      const label = /(?:^|[│|])\s*MODEL:\s*([^│|]+)/i.exec(line);
      if (label) Object.assign(result, fromClaudeLabel(label[1]));
      const mode =
        /^\s*(?:[⏵▶⏸⏩]+\s*)?(accept edits|bypass permissions|plan mode|auto mode|don't ask) on\b/i.exec(
          line,
        );
      if (mode) {
        const modes: Record<string, string> = {
          "accept edits": "acceptEdits",
          "bypass permissions": "bypassPermissions",
          "plan mode": "plan",
          "auto mode": "auto",
          "don't ask": "dontAsk",
        };
        result.access = modes[mode[1].toLowerCase()];
      }
    }
  }
  return result;
}

const fields = { model: "Model", effort: "Effort", access: "Access" } as const;

export class ConversationSettingsBar {
  readonly el = document.createElement("dl");

  private readonly values = new Map<keyof ConversationSettings, HTMLElement>();

  constructor() {
    this.el.className = "conversation-settings";
    this.el.setAttribute("aria-label", "Session settings");
    for (const field of Object.keys(fields) as (keyof ConversationSettings)[]) {
      const chip = document.createElement("div");
      const label = document.createElement("dt");
      const value = document.createElement("dd");
      label.textContent = fields[field];
      chip.append(label, value);
      this.el.append(chip);
      this.values.set(field, value);
    }
    this.update({});
  }

  update(settings: ConversationSettings, defaults: ConversationSettings = {}): void {
    for (const [field, element] of this.values) {
      const raw = settings[field] ?? defaults[field];
      const chip = element.parentElement!;
      chip.hidden = !raw;
      chip.title =
        (settings[field] ? "Session " : "Configured ") +
        fields[field].toLowerCase() +
        ": " +
        (raw ?? "");
      const display = raw && field === "access" ? (accessLabels[raw] ?? raw) : raw;
      const text = display || "";
      if (element.textContent === text) continue;
      element.textContent = text;

      element.parentElement!.classList.toggle(
        "conversation-full-access",
        field === "access" && raw === "danger-full-access",
      );
    }
  }
}
