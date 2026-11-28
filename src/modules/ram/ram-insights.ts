import { resolveProfile } from "../terminal/cli-registry";
import {
  formatBytes,
  formatDuration,
  formatShare,
  terminalName,
  type RamModel,
  type TerminalUse,
} from "./ram-model";

// The plain-language findings of the tab: what stands out in the numbers and
// what can be done about it. Each one names the memory at stake, which is also
// what orders the list.

export type InsightAction =
  | { kind: "suspend"; ptyId: string; label: string }
  | { kind: "reveal"; ptyId: string; label: string }
  | { kind: "limits"; label: string };

export interface Insight {
  id: string;
  bytes: number;
  title: string;
  detail: string;
  /** Something is wrong, rather than something could be saved. */
  warning?: boolean;
  action?: InsightAction;
}

export interface InsightContext {
  /** The terminal memory limit in MB; 0 when off. */
  limitMb: number;
  /** Minutes before idle background agents are suspended; 0 when off. */
  idleMinutes: number;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

const MCP_WORTH_MENTIONING = 150 * MB;
const EXTRA_COPIES_WORTH_MENTIONING = 100 * MB;
const LAUNCHERS_WORTH_MENTIONING = 100 * MB;
const IDLE_AGENT_AFTER_MS = 30 * 60_000;
const IDLE_AGENT_BYTES = 200 * MB;
const HEAVY_COMMAND_BYTES = 300 * MB;
const UNGUARDED_TERMINAL_BYTES = 1.5 * GB;
const HEAVY_WINDOW_BYTES = 600 * MB;
const LOW_MEMORY_SHARE = 0.12;
const HEAVY_SWAP_BYTES = 2 * GB;
const MAX_PER_KIND = 3;

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function isAgent(terminal: TerminalUse): boolean {
  return resolveProfile(terminal.cliId).kind === "ai-cli";
}

function mcpServers(model: RamModel): Insight[] {
  const bytes = model.byCategory.mcp;
  if (bytes < MCP_WORTH_MENTIONING) return [];
  const terminals = model.terminals.filter((terminal) => terminal.servers.length > 0).length;
  return [
    {
      id: "mcp",
      bytes,
      title: `MCP servers take ${formatBytes(bytes)}, ${formatShare(bytes, model.bytes)} of the total`,
      detail:
        `${plural(model.serverInstances, "server")} running across ` +
        `${plural(terminals, "agent terminal")}. Each agent session starts its own copy of every ` +
        "server left enabled. Turn off the ones you are not using in that agent's MCP settings " +
        "(/mcp in Claude Code).",
    },
  ];
}

function repeatedServers(model: RamModel): Insight[] {
  const copies = new Map<string, { count: number; bytes: number; largest: number }>();
  for (const terminal of model.terminals) {
    for (const server of terminal.servers) {
      const seen = copies.get(server.name) ?? { count: 0, bytes: 0, largest: 0 };
      seen.count += 1;
      seen.bytes += server.bytes;
      seen.largest = Math.max(seen.largest, server.bytes);
      copies.set(server.name, seen);
    }
  }
  const repeated = [...copies]
    .filter(([, seen]) => seen.count > 1)
    .sort(([, a], [, b]) => b.bytes - a.bytes);
  const extra = repeated.reduce((total, [, seen]) => total + seen.bytes - seen.largest, 0);
  if (extra < EXTRA_COPIES_WORTH_MENTIONING) return [];
  const [first] = repeated;
  const names = repeated
    .slice(0, 4)
    .map(([name, seen]) => `${name} ×${seen.count}`)
    .join(", ");
  const more = repeated.length > 4 ? ` and ${repeated.length - 4} more` : "";
  return [
    {
      id: "mcp-copies",
      bytes: extra,
      title:
        repeated.length === 1
          ? `${first[0]} is running ${first[1].count} times`
          : `${repeated.length} MCP servers are running more than once`,
      detail:
        `${names}${more}. There is one copy per agent terminal; the copies beyond the first ` +
        `add up to ${formatBytes(extra)}. Keep each server enabled only where you use it.`,
    },
  ];
}

function launchers(model: RamModel): Insight[] {
  if (model.launcherBytes < LAUNCHERS_WORTH_MENTIONING) return [];
  return [
    {
      id: "launchers",
      bytes: model.launcherBytes,
      title: `${plural(model.launchers, "launcher")} hold ${formatBytes(model.launcherBytes)} only to keep a server running`,
      detail:
        "Runners such as npm exec, npx and uvx stay in memory as the parent of the server they " +
        "start. Installing the package and pointing the MCP config at its binary removes them.",
    },
  ];
}

function idleAgents(model: RamModel): Insight[] {
  return model.terminals
    .filter(
      (terminal) =>
        isAgent(terminal) &&
        terminal.idleMs !== null &&
        terminal.idleMs >= IDLE_AGENT_AFTER_MS &&
        terminal.bytes >= IDLE_AGENT_BYTES,
    )
    .slice(0, MAX_PER_KIND)
    .map((terminal) => ({
      id: `idle:${terminal.ptyId}`,
      bytes: terminal.bytes,
      title:
        `${terminalName(terminal)} has been idle for ${formatDuration(terminal.idleMs ?? 0)} ` +
        `and holds ${formatBytes(terminal.bytes)}`,
      detail:
        "Suspending closes it and frees that memory. Resuming reopens the agent's last session.",
      action: { kind: "suspend" as const, ptyId: terminal.ptyId, label: "Suspend" },
    }));
}

function heavyCommands(model: RamModel): Insight[] {
  return model.terminals
    .flatMap((terminal) =>
      terminal.commands
        .filter((command) => !command.byAgent && command.bytes >= HEAVY_COMMAND_BYTES)
        .map((command) => ({ terminal, command })),
    )
    .sort((a, b) => b.command.bytes - a.command.bytes)
    .slice(0, MAX_PER_KIND)
    .map(({ terminal, command }) => ({
      id: `command:${terminal.ptyId}:${command.name}`,
      bytes: command.bytes,
      title: `${command.name} uses ${formatBytes(command.bytes)} in ${terminalName(terminal)}`,
      detail:
        `Running for ${formatDuration(command.uptimeSecs * 1000)} across ` +
        `${plural(command.processes, "process", "processes")}. Stop it there if you no longer need it.`,
      action: { kind: "reveal" as const, ptyId: terminal.ptyId, label: "Show terminal" },
    }));
}

function lowMemory(model: RamModel): Insight[] {
  const { totalBytes, availableBytes, swapUsedBytes } = model.system;
  if (totalBytes <= 0) return [];
  const low = availableBytes / totalBytes < LOW_MEMORY_SHARE;
  if (!low && swapUsedBytes < HEAVY_SWAP_BYTES) return [];
  const swap =
    swapUsedBytes > 0
      ? `${formatBytes(swapUsedBytes)} of swap is in use, which slows everything down. `
      : "";
  return [
    {
      id: "low-memory",
      // The figures are in the sentence; no single amount is at stake.
      bytes: 0,
      warning: true,
      title: `This computer is low on memory: ${formatBytes(availableBytes)} free of ${formatBytes(totalBytes)}`,
      detail: `${swap}polakapi and its terminals account for ${formatBytes(model.bytes)}.`,
    },
  ];
}

function noLimits(model: RamModel, context: InsightContext): Insight[] {
  const terminalBytes = model.bytes - model.app.bytes;
  if (terminalBytes < UNGUARDED_TERMINAL_BYTES) return [];
  if (context.limitMb > 0 || context.idleMinutes > 0) return [];
  return [
    {
      id: "no-limits",
      bytes: 0,
      title: "No memory limit or idle suspend is set",
      detail:
        "polakapi can suspend background terminals once they pass a limit, or after they sit " +
        "idle for a while.",
      action: { kind: "limits", label: "Set limits" },
    },
  ];
}

function heavyWindow(model: RamModel): Insight[] {
  if (model.app.webViewBytes < HEAVY_WINDOW_BYTES) return [];
  return [
    {
      id: "window",
      bytes: model.app.webViewBytes,
      title: `polakapi's own window uses ${formatBytes(model.app.webViewBytes)}`,
      detail:
        "It grows with the number of open terminals and the output they keep. Closing terminals " +
        "you no longer need shrinks it.",
    },
  ];
}

/** Problems first, then the largest saving. */
export function buildInsights(model: RamModel, context: InsightContext): Insight[] {
  const found = [
    ...lowMemory(model),
    ...mcpServers(model),
    ...repeatedServers(model),
    ...launchers(model),
    ...idleAgents(model),
    ...heavyCommands(model),
    ...heavyWindow(model),
    ...noLimits(model, context),
  ];
  return found
    .map((insight, index) => ({ insight, index }))
    .sort(
      (a, b) =>
        Number(b.insight.warning ?? false) - Number(a.insight.warning ?? false) ||
        b.insight.bytes - a.insight.bytes ||
        a.index - b.index,
    )
    .map(({ insight }) => insight);
}
