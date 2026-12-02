export interface CliProfile {
  id: string;
  label: string;
  command: string;
  args?: string[];
  kind: "shell" | "ai-cli";
  resumeArgs?: string[];
}

export const SHELL_PROFILE: CliProfile = {
  id: "shell",
  label: "Shell",
  command: "",
  kind: "shell",
};

export const AI_CLI_PROFILES: CliProfile[] = [
  { id: "claude", label: "Claude", command: "claude", kind: "ai-cli", resumeArgs: ["--continue"] },
  {
    id: "codex",
    label: "Codex",
    command: "codex",
    kind: "ai-cli",
    resumeArgs: ["resume", "--last"],
  },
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
    id: "gemini",
    label: "Gemini",
    command: "gemini",
    kind: "ai-cli",
    resumeArgs: ["--resume"],
  },
];

export const ALL_PROFILES: CliProfile[] = [SHELL_PROFILE, ...AI_CLI_PROFILES];

export function resolveProfile(cliId?: string): CliProfile {
  if (!cliId) return SHELL_PROFILE;
  return ALL_PROFILES.find((p) => p.id === cliId) ?? SHELL_PROFILE;
}

export function projectLaunchArgs(profile: CliProfile, override?: string[]): string[] | undefined {
  const args = override ?? profile.args;
  return profile.id === "codex"
    ? [
        "-c",
        'tui.terminal_title=["session-id","model","reasoning"]',
        "-c",
        'tui.status_line=["model-with-reasoning","permissions","current-dir","context-remaining"]',
        ...(args ?? []),
      ]
    : args;
}
