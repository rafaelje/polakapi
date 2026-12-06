export interface CliProfile {
  id: string;
  label: string;
  command: string;
  args?: string[];
  kind: "shell" | "ai-cli";
  resumeArgs?: string[];
  codeModeFor?: "claude" | "codex";
  description?: string;
}

export const SHELL_PROFILE: CliProfile = {
  id: "shell",
  label: "Shell",
  command: "",
  kind: "shell",
};

const claude: CliProfile = {
  id: "claude",
  label: "Claude",
  command: "claude",
  kind: "ai-cli",
  resumeArgs: ["--continue"],
};
const codex: CliProfile = {
  id: "codex",
  label: "Codex",
  command: "codex",
  kind: "ai-cli",
  resumeArgs: ["resume", "--last"],
};

export const AI_CLI_PROFILES: CliProfile[] = [
  claude,
  codex,
  {
    id: "opencode",
    label: "Opencode",
    command: "opencode",
    kind: "ai-cli",
    resumeArgs: ["--continue"],
  },
  {
    id: "cursor",
    label: "Cursor",
    command: "cursor-agent",
    kind: "ai-cli",
    resumeArgs: ["resume"],
  },
  {
    id: "agy",
    label: "Antigravity",
    command: "agy",
    kind: "ai-cli",
    resumeArgs: ["--continue"],
  },
  {
    ...claude,
    id: "claude-code-mode",
    label: "Claude · Code Mode",
    codeModeFor: "claude",
    description: "Confirm in Claude on first launch.",
  },
  {
    ...codex,
    id: "codex-code-mode",
    label: "Codex · Code Mode",
    codeModeFor: "codex",
    description: "Availability depends on the model.",
  },
];

export const ALL_PROFILES: CliProfile[] = [SHELL_PROFILE, ...AI_CLI_PROFILES];

export function resolveProfile(cliId?: string): CliProfile {
  if (!cliId) return SHELL_PROFILE;
  return ALL_PROFILES.find((p) => p.id === cliId) ?? SHELL_PROFILE;
}
