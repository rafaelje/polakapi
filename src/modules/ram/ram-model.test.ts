import { describe, expect, it } from "vitest";
import { buildModel, formatBytes, formatDuration, formatShare, terminalName } from "./ram-model";
import { GB, MB, NOW, agentProcesses, entry, panes, report } from "./ram-fixtures.test-support";

describe("buildModel", () => {
  it("splits everything into agents, MCP servers, commands and the app", () => {
    const model = buildModel(
      report({
        terminals: [
          { ptyId: "shell", cli: null, cwd: "/work/site", processes: [entry("shell", "zsh", 2)] },
          {
            ptyId: "agent",
            cli: "claude",
            cwd: "/work/api",
            processes: [...agentProcesses(), entry("agent-tool", "cargo", 30, "cargo")],
          },
        ],
      }),
      panes({
        agent: { projectName: "api", cliId: "claude", title: "Fixing tests", idleMs: 90_000 },
      }),
      NOW,
    );

    expect(model.byCategory).toEqual({
      agents: 240 * MB,
      mcp: 320 * MB,
      commands: 32 * MB,
      app: 140 * MB,
    });
    expect(model.bytes).toBe(732 * MB);
    expect(model.launcherBytes).toBe(50 * MB);
    expect(model.launchers).toBe(1);
    expect(model.serverInstances).toBe(2);
    expect(model.app.webViewBytes).toBe(100 * MB);

    // Largest first.
    expect(model.terminals.map((terminal) => terminal.ptyId)).toEqual(["agent", "shell"]);
    const [agent, shell] = model.terminals;
    expect(agent.bytes).toBe(590 * MB);
    expect(agent.idleMs).toBe(90_000);
    expect(agent.title).toBe("Fixing tests");
    expect(terminalName(agent)).toBe("Claude · api");
    expect(agent.servers).toEqual([
      { name: "n8n-mcp", bytes: 200 * MB, launcherBytes: 50 * MB, launchers: 1, processes: 2 },
      { name: "plane-mcp-server", bytes: 120 * MB, launcherBytes: 0, launchers: 0, processes: 1 },
    ]);
    expect(agent.commands).toEqual([
      { name: "cargo", bytes: 30 * MB, processes: 1, byAgent: true, uptimeSecs: 3_600 },
    ]);

    // Unknown to this window: named after its folder, activity unknown.
    expect(shell.idleMs).toBeNull();
    expect(shell.shellBytes).toBe(2 * MB);
    expect(terminalName(shell)).toBe("Shell · site");
  });

  it("groups the processes of one command and maps the backend's CLI names", () => {
    const model = buildModel(
      report({
        terminals: [
          {
            ptyId: "dev",
            cli: null,
            cwd: null,
            processes: [
              entry("shell", "zsh", 2),
              entry("command", "pnpm dev", 90, "pnpm dev", 7_200),
              entry("command", "vite", 160, "pnpm dev", 7_100),
            ],
          },
          {
            ptyId: "cursor",
            cli: "cursor-agent",
            cwd: null,
            processes: [entry("agent", "cursor-agent", 80)],
          },
        ],
      }),
      () => null,
      NOW,
    );
    const [dev, cursor] = model.terminals;
    expect(dev.commands).toEqual([
      { name: "pnpm dev", bytes: 250 * MB, processes: 2, byAgent: false, uptimeSecs: 7_200 },
    ]);
    expect(terminalName(dev)).toBe("Shell");
    expect(cursor.cliId).toBe("cursor");
    expect(terminalName(cursor)).toBe("Cursor");
  });
});

describe("formatting", () => {
  it("writes memory the way people say it", () => {
    expect(formatBytes(0)).toBe("0 MB");
    expect(formatBytes(300_000)).toBe("<1 MB");
    expect(formatBytes(912.4 * MB)).toBe("912 MB");
    expect(formatBytes(1.84 * GB)).toBe("1.8 GB");
    expect(formatBytes(64 * GB)).toBe("64 GB");
    expect(formatBytes(128 * GB)).toBe("128 GB");
  });

  it("writes shares and durations", () => {
    expect(formatShare(0, 100)).toBe("0%");
    expect(formatShare(1, 1_000)).toBe("<1%");
    expect(formatShare(61, 100)).toBe("61%");
    expect(formatShare(5, 0)).toBe("0%");
    expect(formatDuration(20_000)).toBe("under a minute");
    expect(formatDuration(12 * 60_000)).toBe("12 min");
    expect(formatDuration(2.5 * 3_600_000)).toBe("2 h");
    expect(formatDuration(72 * 3_600_000)).toBe("3 days");
  });
});
