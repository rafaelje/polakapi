import type { ConversationAgent } from "./conversation-screen";

export interface ConversationSettings {
  model?: string;
  effort?: string;
  access?: string;
}

export interface ModelChoice {
  id: string;
  label: string;
  description?: string;
  resolved?: string;
  efforts: string[];
  defaultEffort?: string;
}

export interface ConversationDefaults extends ConversationSettings {
  models?: ModelChoice[];
}

export interface AccessChoice {
  id: string;
  label: string;
  description: string;
  picker?: string;
  risky?: boolean;
}

const accessChoices: Record<ConversationAgent, AccessChoice[]> = {
  agy: [],
  claude: [
    {
      id: "default",
      label: "Manual",
      description: "Asks before editing files or running commands",
    },
    { id: "acceptEdits", label: "Accept edits", description: "Edits files without asking first" },
    { id: "plan", label: "Plan", description: "Explores and plans without changing anything" },
    { id: "auto", label: "Auto", description: "Asks only when an action looks risky" },
    {
      id: "bypassPermissions",
      label: "Bypass permissions",
      description: "Never asks. Use only in a sandbox",
      risky: true,
    },
  ],
  codex: [
    {
      id: "workspace-write",
      label: "Ask for approval",
      picker: "Ask for approval",
      description: "Works in this project and asks for anything outside it",
    },
    {
      id: "auto-review",
      label: "Approve for me",
      picker: "Approve for me",
      description: "Asks only for actions that look unsafe",
    },
    {
      id: "read-only",
      label: "Read only",
      picker: "Read Only",
      description: "Reads files and asks before any edit",
    },
    {
      id: "danger-full-access",
      label: "Full access",
      picker: "Full Access",
      description: "Edits anywhere and uses the internet without asking",
      risky: true,
    },
  ],
};

const accessAliases: Record<string, string> = {
  ":workspace": "workspace-write",
  managed: "workspace-write",
  ":read-only": "read-only",
  ":danger-full-access": "danger-full-access",
};

const accessLabels: Record<string, string> = {
  "external-sandbox": "External sandbox",
  "cli-default": "Default",
  dontAsk: "Don’t ask",
};

export function accessOptions(agent: ConversationAgent, current?: string): AccessChoice[] {
  const choices = accessChoices[agent];
  return agent === "claude" && current !== "bypassPermissions"
    ? choices.filter((choice) => !choice.risky)
    : choices;
}

export function accessChoice(
  agent: ConversationAgent,
  access: string | undefined,
): AccessChoice | undefined {
  if (!access) return undefined;
  const id = accessAliases[access] ?? access;
  return (
    accessChoices[agent].find((choice) => choice.id === id) ??
    (accessLabels[access]
      ? { id: access, label: accessLabels[access], description: "" }
      : undefined)
  );
}

const effortNames: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  default: "Default",
  auto: "Auto",
};

export function effortLabel(effort: string): string {
  return effortNames[effort.toLowerCase()] ?? effort;
}

const modelKey = (text: string) =>
  text
    .toLowerCase()
    .replace(/\[1m\]/g, "")
    .replace(/^claude-/, "")
    .replace(/[^a-z0-9]/g, "");

export function findModel(
  models: ModelChoice[],
  model: string | undefined,
): ModelChoice | undefined {
  if (!model) return undefined;
  const key = modelKey(model);
  return models.find((choice) =>
    [choice.id, choice.label, choice.resolved].some((name) => name && modelKey(name) === key),
  );
}

const effortLevels = "none|minimal|low|medium|high|xhigh|max|ultra|default|auto";
const efforts = new Set(effortLevels.split("|"));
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
  const settings = model && /^[\w.-]+$/.test(model) && efforts.has(effort) ? { model, effort } : {};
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
            ...(effort && efforts.has(effort) && { effort }),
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
        /(?:^|[·│])\s*(?:permissions|sandbox):\s*(full access|danger-full-access|read only|read-only|workspace write|workspace-write|ask for approval|approve for me)\s*(?:[·│]|$)/i.exec(
          line,
        );
      if (permissions) {
        const value = permissions[1].toLowerCase().replace(" ", "-");
        result.access =
          value === "full-access"
            ? "danger-full-access"
            : value === "approve-for me"
              ? "auto-review"
              : value === "ask-for approval"
                ? "workspace-write"
                : value;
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
          "ask for approval": "workspace-write",
          "approve for me": "auto-review",
        };
        if (mode && access[mode]) result.access = access[mode];
        result.model = match[1];
        if (match[2]) result.effort = match[2].toLowerCase();
      }
    } else {
      const label = /(?:^|[│|])\s*MODEL:\s*([^│|]+)/i.exec(line);
      if (label) Object.assign(result, fromClaudeLabel(label[1]));
      const mode =
        /^\s*(?:[⏵▶⏸⏩]+\s*)?(manual mode|accept edits|bypass permissions|plan mode|auto mode|don't ask) on\b/i.exec(
          line,
        );
      if (mode) {
        const modes: Record<string, string> = {
          "manual mode": "default",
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
