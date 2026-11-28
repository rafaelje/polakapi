import type { PaneInfo } from "./ram-model";
import type { MemoryReport, ProcessEntry, ProcessKind } from "./types";

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
export const NOW = 1_800_000_000_000;

let nextPid = 100;

export function entry(
  kind: ProcessKind,
  name: string,
  mb: number,
  group: string | null = null,
  uptimeSecs = 3_600,
): ProcessEntry {
  nextPid += 1;
  return { pid: nextPid, kind, name, group, bytes: mb * MB, uptimeSecs };
}

/** A Claude session with two MCP servers, one of them behind a launcher. */
export function agentProcesses(): ProcessEntry[] {
  return [
    entry("agent", "claude", 240),
    entry("launcher", "npm exec", 50, "n8n-mcp"),
    entry("mcp", "n8n-mcp", 150, "n8n-mcp"),
    entry("mcp", "plane-mcp-server", 120, "plane-mcp-server"),
  ];
}

export function report(overrides: Partial<MemoryReport> = {}): MemoryReport {
  return {
    measure: "footprint",
    system: { totalBytes: 64 * GB, availableBytes: 32 * GB, swapUsedBytes: 0, swapTotalBytes: 0 },
    app: [entry("app", "polakapi", 40), entry("web-view", "Web view · content", 100)],
    terminals: [],
    ...overrides,
  };
}

export function panes(
  known: Record<string, Partial<PaneInfo> & { idleMs?: number }>,
): (ptyId: string) => PaneInfo | null {
  return (ptyId) => {
    const pane = known[ptyId];
    if (!pane) return null;
    return {
      projectName: pane.projectName ?? null,
      cliId: pane.cliId ?? "shell",
      title: pane.title ?? null,
      lastActivityAt: NOW - (pane.idleMs ?? 0),
    };
  };
}
