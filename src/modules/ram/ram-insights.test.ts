import { describe, expect, it } from "vitest";
import { buildInsights, type InsightContext } from "./ram-insights";
import { buildModel, type PaneInfo } from "./ram-model";
import { GB, NOW, agentProcesses, entry, panes, report } from "./ram-fixtures.test-support";
import type { MemoryReport } from "./types";

const OFF: InsightContext = { limitMb: 0, idleMinutes: 0 };

function insights(
  data: MemoryReport,
  describe: (ptyId: string) => PaneInfo | null = () => null,
  context = OFF,
) {
  return buildInsights(buildModel(data, describe, NOW), context);
}

const twoAgents = (): MemoryReport =>
  report({
    terminals: [
      { ptyId: "a", cli: "claude", cwd: "/work/api", processes: agentProcesses() },
      { ptyId: "b", cli: "claude", cwd: "/work/site", processes: agentProcesses() },
    ],
  });

describe("buildInsights", () => {
  it("has nothing to say about a light setup", () => {
    const found = insights(
      report({
        terminals: [
          { ptyId: "a", cli: "claude", cwd: null, processes: [entry("agent", "claude", 190)] },
        ],
      }),
    );
    expect(found).toEqual([]);
  });

  it("leads with what MCP servers cost and how to turn them off", () => {
    const [first] = insights(twoAgents());
    expect(first.id).toBe("mcp");
    expect(first.title).toBe("MCP servers take 640 MB, 51% of the total");
    expect(first.detail).toContain("4 servers running across 2 agent terminals");
    expect(first.detail).toContain("/mcp");
  });

  it("counts the copies of a server beyond the first, and the launchers", () => {
    const found = insights(twoAgents());
    const copies = found.find((insight) => insight.id === "mcp-copies");
    expect(copies?.title).toBe("2 MCP servers are running more than once");
    expect(copies?.bytes).toBe(320 * 1024 * 1024);
    expect(copies?.detail).toContain("n8n-mcp ×2, plane-mcp-server ×2");

    const launchers = found.find((insight) => insight.id === "launchers");
    expect(launchers?.title).toBe("2 launchers hold 100 MB only to keep a server running");
  });

  it("offers to suspend agents that sit idle, never shells or busy agents", () => {
    const data = report({
      terminals: [
        { ptyId: "idle", cli: "claude", cwd: null, processes: [entry("agent", "claude", 400)] },
        { ptyId: "busy", cli: "claude", cwd: null, processes: [entry("agent", "claude", 400)] },
        {
          ptyId: "shell",
          cli: null,
          cwd: null,
          processes: [entry("command", "vite", 280, "vite")],
        },
        { ptyId: "small", cli: "codex", cwd: null, processes: [entry("agent", "codex", 80)] },
      ],
    });
    const found = insights(
      data,
      panes({
        idle: { projectName: "api", cliId: "claude", idleMs: 2 * 3_600_000 },
        busy: { projectName: "api", cliId: "claude", idleMs: 5_000 },
        shell: { projectName: "api", cliId: "shell", idleMs: 9 * 3_600_000 },
        small: { projectName: "api", cliId: "codex", idleMs: 9 * 3_600_000 },
      }),
    );
    expect(found.map((insight) => insight.id)).toEqual(["idle:idle"]);
    expect(found[0].title).toBe("Claude · api has been idle for 2 h and holds 400 MB");
    expect(found[0].action).toEqual({ kind: "suspend", ptyId: "idle", label: "Suspend" });
  });

  it("points at heavy commands the user started, not the agent's own", () => {
    const data = report({
      terminals: [
        {
          ptyId: "dev",
          cli: null,
          cwd: "/work/site",
          processes: [
            entry("shell", "zsh", 2),
            entry("command", "pnpm dev", 100, "pnpm dev", 7_200),
            entry("command", "vite", 260, "pnpm dev", 7_200),
          ],
        },
        {
          ptyId: "agent",
          cli: "claude",
          cwd: null,
          processes: [entry("agent", "claude", 100), entry("agent-tool", "cargo", 900, "cargo")],
        },
      ],
    });
    const found = insights(data);
    expect(found.map((insight) => insight.id)).toEqual(["command:dev:pnpm dev"]);
    expect(found[0].title).toBe("pnpm dev uses 360 MB in Shell · site");
    expect(found[0].detail).toContain("Running for 2 h across 2 processes");
    expect(found[0].action).toEqual({ kind: "reveal", ptyId: "dev", label: "Show terminal" });
  });

  it("puts a computer that is low on memory before any saving", () => {
    const data = twoAgents();
    data.system = {
      totalBytes: 16 * GB,
      availableBytes: 1.4 * GB,
      swapUsedBytes: 3 * GB,
      swapTotalBytes: 4 * GB,
    };
    const [first, second] = insights(data);
    expect(first.warning).toBe(true);
    expect(first.title).toBe("This computer is low on memory: 1.4 GB free of 16 GB");
    expect(first.detail).toContain("3 GB of swap is in use");
    expect(second.id).toBe("mcp");
  });

  it("suggests limits only when terminals are heavy and none is set", () => {
    const heavy = report({
      terminals: [
        { ptyId: "a", cli: "claude", cwd: null, processes: [entry("agent", "claude", 1_800)] },
      ],
    });
    const last = (context: InsightContext) => insights(heavy, () => null, context).slice(-1)[0];
    expect(last(OFF)?.action).toEqual({ kind: "limits", label: "Set limits" });
    expect(last({ limitMb: 4_000, idleMinutes: 0 })).toBeUndefined();
    expect(last({ limitMb: 0, idleMinutes: 30 })).toBeUndefined();
  });

  it("mentions the app's own window once it grows large", () => {
    const found = insights(
      report({ app: [entry("app", "polakapi", 40), entry("web-view", "Web view · content", 700)] }),
    );
    expect(found.map((insight) => insight.id)).toEqual(["window"]);
    expect(found[0].title).toBe("polakapi's own window uses 700 MB");
  });
});
