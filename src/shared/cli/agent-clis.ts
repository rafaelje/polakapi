import type { AgentCli as BaseAgentCli } from "../agent-cli";

export const AGENT_CLIS = [
  "claude",
  "codex",
  "opencode",
] as const satisfies readonly BaseAgentCli[];
export type AgentCli = (typeof AGENT_CLIS)[number];

export function isAgentCli(value: string): value is AgentCli {
  return (AGENT_CLIS as readonly string[]).includes(value);
}
