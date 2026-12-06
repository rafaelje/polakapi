import { resolveProfile } from "../terminal/cli-registry";
import type { MemoryReport, ProcessEntry, ProcessKind, SystemMemory } from "./types";

// Turns the raw process list into what the tab shows: totals per category,
// and for each terminal its agent, its MCP servers and its commands.

export type RamCategory = "agents" | "mcp" | "commands" | "app";

export const CATEGORY_ORDER: readonly RamCategory[] = ["agents", "mcp", "commands", "app"];

export const CATEGORY_LABEL: Record<RamCategory, string> = {
  agents: "AI agents",
  mcp: "MCP servers",
  commands: "Commands and shells",
  app: "polakapi",
};

const CATEGORY_OF: Record<ProcessKind, RamCategory> = {
  agent: "agents",
  mcp: "mcp",
  launcher: "mcp",
  "agent-tool": "commands",
  shell: "commands",
  command: "commands",
  app: "app",
  "web-view": "app",
};

/** Program names the backend reports, mapped to the app's CLI ids. */
const CLI_ID_BY_PROGRAM: Record<string, string> = { "cursor-agent": "cursor" };

/** What this window knows about a terminal; null for one it does not render. */
export interface PaneInfo {
  projectName: string | null;
  cliId: string;
  /** What the terminal is doing, or its title. */
  title: string | null;
  lastActivityAt: number;
}

export interface ServerUse {
  name: string;
  bytes: number;
  /** Part of `bytes` held by launchers such as `npm exec`. */
  launcherBytes: number;
  launchers: number;
  processes: number;
}

export interface CommandUse {
  name: string;
  bytes: number;
  processes: number;
  /** Started by the agent rather than typed by the user. */
  byAgent: boolean;
  uptimeSecs: number;
}

export interface TerminalUse {
  ptyId: string;
  cliId: string;
  cliLabel: string;
  projectName: string | null;
  /** Folder name, used when the project is unknown. */
  folder: string | null;
  title: string | null;
  /** Time since the terminal last showed output or took input; null when unknown. */
  idleMs: number | null;
  bytes: number;
  byCategory: Record<RamCategory, number>;
  agentBytes: number;
  shellBytes: number;
  servers: ServerUse[];
  commands: CommandUse[];
}

export interface AppUse {
  bytes: number;
  parts: Array<{ name: string; bytes: number }>;
  webViewBytes: number;
}

export interface RamModel {
  measure: MemoryReport["measure"];
  system: SystemMemory;
  bytes: number;
  byCategory: Record<RamCategory, number>;
  launcherBytes: number;
  launchers: number;
  /** MCP server instances across every terminal. */
  serverInstances: number;
  app: AppUse;
  /** Largest first. */
  terminals: TerminalUse[];
}

function emptyCategories(): Record<RamCategory, number> {
  return { agents: 0, mcp: 0, commands: 0, app: 0 };
}

function sum(entries: readonly ProcessEntry[]): number {
  return entries.reduce((total, entry) => total + entry.bytes, 0);
}

function folderName(cwd: string | null): string | null {
  if (!cwd) return null;
  const parts = cwd.split(/[\\/]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? null;
}

function groupBy(entries: readonly ProcessEntry[]): Map<string, ProcessEntry[]> {
  const groups = new Map<string, ProcessEntry[]>();
  for (const entry of entries) {
    const key = entry.group ?? entry.name;
    const members = groups.get(key);
    if (members) members.push(entry);
    else groups.set(key, [entry]);
  }
  return groups;
}

function serversOf(processes: readonly ProcessEntry[]): ServerUse[] {
  const members = processes.filter((entry) => entry.kind === "mcp" || entry.kind === "launcher");
  return [...groupBy(members)]
    .map(([name, entries]) => {
      const launchers = entries.filter((entry) => entry.kind === "launcher");
      return {
        name,
        bytes: sum(entries),
        launcherBytes: sum(launchers),
        launchers: launchers.length,
        processes: entries.length,
      };
    })
    .sort((a, b) => b.bytes - a.bytes);
}

function commandsOf(processes: readonly ProcessEntry[]): CommandUse[] {
  const members = processes.filter(
    (entry) => entry.kind === "command" || entry.kind === "agent-tool",
  );
  return [...groupBy(members)]
    .map(([name, entries]) => ({
      name,
      bytes: sum(entries),
      processes: entries.length,
      byAgent: entries.some((entry) => entry.kind === "agent-tool"),
      uptimeSecs: Math.max(...entries.map((entry) => entry.uptimeSecs)),
    }))
    .sort((a, b) => b.bytes - a.bytes);
}

export function buildModel(
  report: MemoryReport,
  describe: (ptyId: string) => PaneInfo | null,
  now: number,
): RamModel {
  const byCategory = emptyCategories();
  const terminals: TerminalUse[] = report.terminals.map((terminal) => {
    const info = describe(terminal.ptyId);
    const fallbackCli = terminal.cli ? (CLI_ID_BY_PROGRAM[terminal.cli] ?? terminal.cli) : "shell";
    const cliId = info?.cliId ?? fallbackCli;
    const profile = resolveProfile(cliId);
    const categories = emptyCategories();
    for (const entry of terminal.processes) categories[CATEGORY_OF[entry.kind]] += entry.bytes;
    for (const category of CATEGORY_ORDER) byCategory[category] += categories[category];
    return {
      ptyId: terminal.ptyId,
      cliId: profile.codeModeFor ?? cliId,
      cliLabel: profile.label,
      projectName: info?.projectName ?? null,
      folder: folderName(terminal.cwd),
      title: info?.title ?? null,
      idleMs: info ? Math.max(0, now - info.lastActivityAt) : null,
      bytes: sum(terminal.processes),
      byCategory: categories,
      agentBytes: sum(terminal.processes.filter((entry) => entry.kind === "agent")),
      shellBytes: sum(terminal.processes.filter((entry) => entry.kind === "shell")),
      servers: serversOf(terminal.processes),
      commands: commandsOf(terminal.processes),
    };
  });
  terminals.sort((a, b) => b.bytes - a.bytes);

  const appBytes = sum(report.app);
  byCategory.app += appBytes;
  const launchers = report.terminals.flatMap((terminal) =>
    terminal.processes.filter((entry) => entry.kind === "launcher"),
  );
  return {
    measure: report.measure,
    system: report.system,
    bytes: CATEGORY_ORDER.reduce((total, category) => total + byCategory[category], 0),
    byCategory,
    launcherBytes: sum(launchers),
    launchers: launchers.length,
    serverInstances: terminals.reduce((count, terminal) => count + terminal.servers.length, 0),
    app: {
      bytes: appBytes,
      parts: report.app.map((entry) => ({ name: entry.name, bytes: entry.bytes })),
      webViewBytes: sum(report.app.filter((entry) => entry.kind === "web-view")),
    },
    terminals,
  };
}

/** "Claude · simple-c": the CLI and where it runs. */
export function terminalName(terminal: TerminalUse): string {
  const place = terminal.projectName ?? terminal.folder;
  return place ? `${terminal.cliLabel} · ${place}` : terminal.cliLabel;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

export function formatBytes(bytes: number): string {
  if (bytes >= GB) {
    const gb = bytes / GB;
    return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1).replace(/\.0$/, "")} GB`;
  }
  if (bytes >= MB) return `${Math.round(bytes / MB)} MB`;
  return bytes > 0 ? "<1 MB" : "0 MB";
}

export function formatShare(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return "0%";
  const share = (part / whole) * 100;
  return share < 1 ? "<1%" : `${Math.round(share)}%`;
}

export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}
