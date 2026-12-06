import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { LayoutTemplate, ProjectId } from "../workspaces/state/types";
import { terminalLayoutPaneIds, type TerminalLayoutNode } from "./terminal-layout";
import type { TerminalSpec } from "./types";

import { terminalManagerFixture as fake } from "./terminal-manager.test-support";
import { splitFocusedTerminal } from "./terminal-splits";

import { reloadAllPanes } from "./terminal-batch";
import { TerminalManager } from "./terminal-manager";
function pid(id: string): ProjectId {
  return id as ProjectId;
}

function makeManager(opts?: {
  activeCliId?: string;
  layout?: TerminalLayoutNode;
}): TerminalManager {
  const manager = new TerminalManager({
    projectId: pid("p1"),
    defaultCwd: "/tmp/project",
    activeCliId: opts?.activeCliId,
    layout: opts?.layout,
  });
  onTestFinished(() => manager.dispose());
  return manager;
}

describe("TerminalManager CLI wiring", () => {
  beforeEach(() => {
    fake.reset();
  });

  it("defaults to the shell profile when no spec and no activeCli set", async () => {
    const manager = makeManager();
    expect(manager.getActiveCli()).toBe("shell");

    await manager.addPane();

    expect(fake.attachCalls).toHaveLength(1);
    expect(fake.attachCalls[0]?.opts?.command).toBeUndefined();
    expect(fake.attachCalls[0]?.opts?.args).toBeUndefined();
    expect(fake.attachCalls[0]?.opts?.cwd).toBe("/tmp/project");

    const [spec] = manager.specs();
    expect(spec?.cliId).toBe("shell");
  });

  it("uses activeCliId when addPane is called without an explicit cliId", async () => {
    const manager = makeManager();
    manager.setActiveCli("claude");

    await manager.addPane();

    expect(fake.attachCalls[0]?.opts?.command).toBe("claude");

    const [spec] = manager.specs();
    expect(spec?.cliId).toBe("claude");
  });

  it("lets an explicit spec.cliId override the manager activeCliId", async () => {
    const manager = makeManager();
    manager.setActiveCli("claude");

    await manager.addPane({ cliId: "codex" });

    expect(fake.attachCalls[0]?.opts?.command).toBe("codex");

    const [spec] = manager.specs();
    expect(spec?.cliId).toBe("codex");
  });

  it("falls back to the shell profile for an unknown cliId", async () => {
    const manager = makeManager();

    await manager.addPane({ cliId: "definitely-not-a-cli" });

    expect(fake.attachCalls[0]?.opts?.command).toBeUndefined();

    const [spec] = manager.specs();
    expect(spec?.cliId).toBe("shell");
  });

  it("restoreSpecs spawns each pane with its persisted cliId", async () => {
    const manager = makeManager();
    const specs: TerminalSpec[] = [
      { id: "ignored-1", cliId: "claude" },
      { id: "ignored-2", cliId: "codex" },
      { id: "ignored-3" },
    ];

    await manager.restoreSpecs(specs);

    expect(fake.attachCalls[0]?.opts?.command).toBe("claude");
    expect(fake.attachCalls[1]?.opts?.command).toBe("codex");
    expect(fake.attachCalls[2]?.opts?.command).toBeUndefined();

    const out = manager.specs();
    expect(out.map((s) => s.cliId)).toEqual(["claude", "codex", "shell"]);
  });

  it("forwards cliId through attach opts so the badge can render", async () => {
    const manager = makeManager();
    manager.setActiveCli("codex");

    await manager.addPane();

    expect(fake.attachCalls[0]?.opts?.cliId).toBe("codex");
  });

  it("respawnPane preserves cwd / title / startupCmd and updates cliId", async () => {
    const manager = makeManager();
    await manager.addPane({ title: "build", cwd: "/srv", startupCmd: "pnpm dev" });

    const [oldSpec] = manager.specs();
    if (!oldSpec) throw new Error("expected an initial spec");
    expect(oldSpec.cliId).toBe("shell");

    await manager.respawnPane(oldSpec.id, "claude");

    const [newSpec] = manager.specs();
    expect(newSpec?.cliId).toBe("claude");
    expect(newSpec?.title).toBe("build");
    expect(newSpec?.cwd).toBe("/srv");
    expect(newSpec?.startupCmd).toBe("pnpm dev");
    // The id changes because a new PTY is minted.
    expect(newSpec?.id).not.toBe(oldSpec.id);
  });

  it("seeds activeCliId from options when provided", async () => {
    const manager = makeManager({ activeCliId: "codex" });
    expect(manager.getActiveCli()).toBe("codex");

    await manager.addPane();

    expect(fake.attachCalls[0]?.opts?.command).toBe("codex");
  });

  it("respawnPane ignores re-entrant calls for the same ptyId", async () => {
    const manager = makeManager();
    await manager.addPane({ title: "x" });
    const [oldSpec] = manager.specs();
    if (!oldSpec) throw new Error("expected an initial spec");

    const first = manager.respawnPane(oldSpec.id, "claude");
    // Second call while the first is still in flight — must be a no-op.
    const second = manager.respawnPane(oldSpec.id, "codex");
    await Promise.all([first, second]);

    expect(manager.specs()).toHaveLength(1);
    expect(manager.specs()[0]?.cliId).toBe("claude");
  });

  it("respawnPane preserves the pane's grid slot", async () => {
    const manager = makeManager();
    await manager.addPane({ title: "a" });
    await manager.addPane({ title: "b" });
    await manager.addPane({ title: "c" });

    const before = manager.ids();
    const targetId = before[1];
    if (!targetId) throw new Error("expected three panes");
    const leftId = before[0];
    const rightId = before[2];

    await manager.respawnPane(targetId, "claude");

    const after = manager.ids();
    expect(after).toHaveLength(3);
    expect(after[0]).toBe(leftId);
    expect(after[2]).toBe(rightId);
    expect(after[1]).not.toBe(targetId);
    expect(manager.specs()[1]?.cliId).toBe("claude");
    expect(manager.specs()[1]?.title).toBe("b");
    expect(terminalLayoutPaneIds(manager.layoutSnapshot)).toEqual(after);
  });

  it("docks live panes without attaching replacements", async () => {
    const manager = makeManager();
    await manager.addPane({ title: "a" });
    await manager.addPane({ title: "b" });
    const [firstId, secondId] = manager.ids();
    if (!firstId || !secondId) throw new Error("expected two panes");

    manager.dock(secondId, firstId, "bottom");

    expect(fake.attachCalls).toHaveLength(2);
    expect(manager.ids()).toEqual([firstId, secondId]);
    expect(manager.layoutSnapshot).toMatchObject({
      type: "split",
      axis: "column",
      first: { paneId: firstId },
      second: { paneId: secondId },
    });
  });

  it.each([
    ["right", "row"],
    ["bottom", "column"],
  ] as const)(
    "splits the focused pane in half toward %s without rearranging its neighbor",
    async (position, axis) => {
      const manager = makeManager();
      await manager.addPane();
      await manager.addPane();
      const [first, second] = manager.ids();
      manager.setFocus(first);
      await splitFocusedTerminal(manager, position);
      const third = manager.focusedPaneId;
      expect(fake.attachCalls).toHaveLength(3);
      expect(manager.layoutSnapshot).toEqual({
        type: "split",
        axis: "row",
        ratio: 0.5,
        first: {
          type: "split",
          axis,
          ratio: 0.5,
          first: { type: "pane", paneId: first },
          second: { type: "pane", paneId: third },
        },
        second: { type: "pane", paneId: second },
      });
      expect(manager.ids()).toEqual([first, third, second]);
      expect(fake.attachCalls[2].opts?.cwd).toBe("/tmp/project");
    },
  );

  it("opens the first terminal when splitting an empty project", async () => {
    const manager = makeManager();
    await splitFocusedTerminal(manager, "bottom");
    expect(manager.ids()).toHaveLength(1);
    expect(manager.layoutSnapshot).toEqual({ type: "pane", paneId: manager.ids()[0] });
  });

  it("collapses the layout after a pane closes", async () => {
    const manager = makeManager();
    await manager.addPane({ title: "a" });
    await manager.addPane({ title: "b" });
    const [firstId, secondId] = manager.ids();
    if (!firstId || !secondId) throw new Error("expected two panes");

    await manager.close(firstId);

    expect(manager.layoutSnapshot).toEqual({ type: "pane", paneId: secondId });
  });

  it("restores a persisted split by remapping regenerated PTY ids", async () => {
    const persistedLayout: TerminalLayoutNode = {
      type: "split",
      axis: "column",
      ratio: 0.7,
      first: { type: "pane", paneId: "old-a" },
      second: { type: "pane", paneId: "old-b" },
    };
    const manager = makeManager({ layout: persistedLayout });

    await manager.restoreSpecs([
      { id: "old-a", title: "a" },
      { id: "old-b", title: "b" },
    ]);

    expect(manager.ids()).toEqual(["pty-1", "pty-2"]);
    expect(manager.layoutSnapshot).toEqual({
      type: "split",
      axis: "column",
      ratio: 0.7,
      first: { type: "pane", paneId: "pty-1" },
      second: { type: "pane", paneId: "pty-2" },
    });
  });

  it("reload all puts every pane back in its place, size and directory", async () => {
    const arrangement: TerminalLayoutNode = {
      type: "split",
      axis: "row",
      ratio: 0.3,
      first: { type: "pane", paneId: "old-a" },
      second: {
        type: "split",
        axis: "column",
        ratio: 0.8,
        first: { type: "pane", paneId: "old-b" },
        second: { type: "pane", paneId: "old-c" },
      },
    };
    const manager = makeManager({ layout: arrangement });
    await manager.restoreSpecs([
      { id: "old-a", title: "a", cwd: "/one", cliId: "claude", launchArgs: ["--continue"] },
      { id: "old-b", title: "b", cwd: "/two" },
      { id: "old-c", title: "c", cwd: "/three", startupCmd: "pnpm dev" },
    ]);
    const before = manager.ids();

    await reloadAllPanes(manager);

    const after = manager.ids();
    expect(after).toHaveLength(3);
    expect(after.some((id) => before.includes(id))).toBe(false);
    // Same tree, same axes, same ratios — only the ids are new.
    expect(manager.layoutSnapshot).toEqual({
      type: "split",
      axis: "row",
      ratio: 0.3,
      first: { type: "pane", paneId: after[0] },
      second: {
        type: "split",
        axis: "column",
        ratio: 0.8,
        first: { type: "pane", paneId: after[1] },
        second: { type: "pane", paneId: after[2] },
      },
    });
    const byTitle = new Map(manager.specs().map((spec) => [spec.title, spec]));
    expect(byTitle.get("a")).toMatchObject({ id: after[0], cwd: "/one", cliId: "claude" });
    expect(byTitle.get("b")).toMatchObject({ id: after[1], cwd: "/two" });
    expect(byTitle.get("c")).toMatchObject({ id: after[2], cwd: "/three", startupCmd: "pnpm dev" });
    // Reopened fresh: the resume flag does not come back.
    expect(byTitle.get("a")?.launchArgs).toBeUndefined();
  });

  it("repairs a partial restored layout and includes each pane once", async () => {
    const partial = {
      type: "split",
      axis: "row",
      ratio: 0.5,
      first: { type: "pane", paneId: "old-a" },
      second: { type: "pane", paneId: "missing" },
    } as TerminalLayoutNode;
    const manager = makeManager({ layout: partial });

    await manager.restoreSpecs([{ id: "old-a" }, { id: "old-b" }]);

    expect(terminalLayoutPaneIds(manager.layoutSnapshot)).toEqual(["pty-1", "pty-2"]);
  });
});

describe("TerminalManager applyTemplate", () => {
  beforeEach(() => {
    fake.reset();
  });

  const template: LayoutTemplate = {
    id: "tpl",
    name: "claude + shell",
    specs: [
      { id: "tpl-a", cliId: "claude" },
      { id: "tpl-b", cliId: "shell", startupCmd: "pnpm dev" },
    ],
    layout: {
      type: "split",
      axis: "column",
      ratio: 0.6,
      first: { type: "pane", paneId: "tpl-a" },
      second: { type: "pane", paneId: "tpl-b" },
    },
  };

  it("spawns every spec into defaultCwd when no panes exist", async () => {
    const manager = makeManager();

    await manager.applyTemplate(template);

    expect(fake.attachCalls).toHaveLength(2);
    expect(fake.attachCalls.map((c) => c.opts?.cwd)).toEqual(["/tmp/project", "/tmp/project"]);
    expect(fake.attachCalls[0]?.opts?.command).toBe("claude");
    expect(manager.layoutSnapshot).toEqual({
      type: "split",
      axis: "column",
      ratio: 0.6,
      first: { type: "pane", paneId: "pty-1" },
      second: { type: "pane", paneId: "pty-2" },
    });
    const specs = manager.specs();
    expect(specs.map((s) => s.cliId)).toEqual(["claude", "shell"]);
    expect(specs[1]?.startupCmd).toBe("pnpm dev");
  });

  it("reuses an existing pane with a matching cliId and only spawns the rest", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "claude" });

    await manager.applyTemplate(template);

    expect(fake.attachCalls).toHaveLength(2);
    expect(manager.layoutSnapshot).toEqual({
      type: "split",
      axis: "column",
      ratio: 0.6,
      first: { type: "pane", paneId: "pty-1" },
      second: { type: "pane", paneId: "pty-2" },
    });
  });

  it("keeps panes the template does not consume, appended after the tree", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "codex" });

    await manager.applyTemplate(template);

    expect(terminalLayoutPaneIds(manager.layoutSnapshot)).toEqual(["pty-2", "pty-3", "pty-1"]);
    expect(manager.specs().map((s) => s.cliId)).toEqual(["claude", "shell", "codex"]);
  });
});

describe("TerminalManager suspend/resume", () => {
  beforeEach(() => {
    fake.reset();
  });

  it("suspendPane kills the pty, flags the spec, and keeps the pane mounted", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "claude" });
    const [id] = manager.ids();

    manager.suspendPane(id);

    const { ptyKill } = await import("./pty-client");
    expect(ptyKill).toHaveBeenCalledWith(id);
    expect(manager.specs()[0]?.suspended).toBe(true);
    expect(manager.ids()).toEqual([id]);
    expect(manager.size).toBe(1);
    manager.markExited(id);
    expect(manager.size).toBe(0);
    expect(manager.ids()).toEqual([id]);
  });

  it.each(["claude", "claude-code-mode"])("resumes %s in the same slot", async (cliId) => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell" });
    await manager.addPane({ cliId, startupCmd: "echo hi" });
    await manager.addPane({ cliId: "shell" });
    const suspendedId = manager.ids()[1];

    manager.suspendPane(suspendedId);
    manager.markExited(suspendedId);
    await manager.resumePane(suspendedId);

    const lastAttach = fake.attachCalls[fake.attachCalls.length - 1];
    expect(lastAttach?.opts?.command).toBe("claude");
    expect(lastAttach?.opts?.cliId).toBe(cliId);
    expect(lastAttach?.opts?.args).toEqual(["--continue"]);
    expect(manager.ids()[1]).toBe(lastAttach?.ptyId);
    expect(manager.specs()[1]?.suspended).toBeUndefined();
    expect(manager.specs()[1]?.startupCmd).toBe("echo hi");
  });

  it("resumePane is a no-op for live or unknown panes", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "claude" });
    const [id] = manager.ids();
    const before = fake.attachCalls.length;

    await manager.resumePane(id);
    await manager.resumePane("ghost");

    expect(fake.attachCalls.length).toBe(before);
  });

  it("suspendAll only touches live panes", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "claude" });
    await manager.addPane({ cliId: "codex" });
    const [a, b] = manager.ids();
    manager.suspendPane(a);
    manager.markExited(a);

    manager.suspendAll();

    expect(manager.specs().map((s) => s.suspended)).toEqual([true, true]);
    manager.markExited(b);
    expect(manager.size).toBe(0);
  });

  it("restoreSpecs mounts suspended specs as placeholders without spawning", async () => {
    const manager = makeManager();

    await manager.restoreSpecs([
      { id: "old-live", cliId: "shell" },
      { id: "old-suspended", cliId: "claude", suspended: true },
    ]);

    expect(fake.attachCalls).toHaveLength(1);
    expect(fake.placeholderCalls).toEqual([{ cliId: "claude" }]);
    expect(manager.ids()).toEqual(["pty-1", "old-suspended"]);
    expect(manager.size).toBe(1);
    expect(terminalLayoutPaneIds(manager.layoutSnapshot)).toContain("old-suspended");
  });
});

describe("TerminalManager resumeAll / shell command replay", () => {
  beforeEach(async () => {
    fake.reset();
    vi.useFakeTimers();
    const { ptyWrite } = await import("./pty-client");
    vi.mocked(ptyWrite).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("resumePane preserves shell command metadata across repeated resume cycles", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell" });
    let [id] = manager.ids();
    fake.emitShellCommand(id, "lazygit");
    for (let cycle = 0; cycle < 2; cycle += 1) {
      manager.suspendPane(id);
      manager.markExited(id);
      await manager.resumePane(id);
      [id] = manager.ids();
    }
    expect(manager.specs()[0]?.lastShellCommand).toBe("lazygit");
  });
  it("resumePane does not replay non-whitelisted commands like git push", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell" });
    const [id] = manager.ids();
    fake.emitShellCommand(id, "git push origin main");
    manager.suspendPane(id);
    manager.markExited(id);
    await manager.resumePane(id);
    await vi.advanceTimersByTimeAsync(1000);
    const { ptyWrite } = await import("./pty-client");
    expect(ptyWrite).not.toHaveBeenCalled();
  });
  it("resumePane does not persist or replay alias commands", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell" });
    const [id] = manager.ids();
    fake.emitShellCommand(id, "gpush", true);
    manager.suspendPane(id);
    manager.markExited(id);
    await manager.resumePane(id);
    await vi.advanceTimersByTimeAsync(1000);
    const { ptyWrite } = await import("./pty-client");
    expect(manager.specs()[0]?.lastShellCommand).toBeUndefined();
    expect(ptyWrite).not.toHaveBeenCalled();
  });
  it("resumePane skips startupCmd when replaying a captured command", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell", startupCmd: "npm run dev" });
    const [id] = manager.ids();
    fake.emitShellCommand(id, "lazygit");
    manager.suspendPane(id);
    manager.markExited(id);
    const { ptyWrite } = await import("./pty-client");
    vi.mocked(ptyWrite).mockClear();
    await manager.resumePane(id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ptyWrite).toHaveBeenCalledTimes(1);
    expect(ptyWrite).toHaveBeenCalledWith(manager.ids()[0], "lazygit\r");
  });

  it("resumePane does not replay anything when no command was captured", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell" });
    const [id] = manager.ids();

    manager.suspendPane(id);
    manager.markExited(id);
    await manager.resumePane(id);
    await vi.advanceTimersByTimeAsync(1000);

    const { ptyWrite } = await import("./pty-client");
    expect(ptyWrite).not.toHaveBeenCalled();
  });

  it("resumeAll resumes every suspended pane and skips live ones", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell" }); // will be suspended, with a command
    await manager.addPane({ cliId: "claude" }); // will be suspended
    await manager.addPane({ cliId: "shell" }); // stays live
    const [shellId, claudeId, liveShellId] = manager.ids();
    fake.emitShellCommand(shellId, "lazygit");

    manager.suspendPane(shellId);
    manager.markExited(shellId);
    manager.suspendPane(claudeId);
    manager.markExited(claudeId);

    await manager.resumeAll();
    await vi.advanceTimersByTimeAsync(1000);

    expect(manager.specs().every((s) => !s.suspended)).toBe(true);
    const lastClaudeAttach = [...fake.attachCalls]
      .reverse()
      .find((c) => c.opts?.command === "claude");
    expect(lastClaudeAttach?.opts?.args).toEqual(["--continue"]);
    const { ptyWrite } = await import("./pty-client");
    expect(vi.mocked(ptyWrite).mock.calls).toContainEqual([expect.any(String), "lazygit\r"]);
    // The still-live shell pane was never touched.
    expect(manager.ids()).toContain(liveShellId);
  });

  it("resumeAll resumes multiple suspended panes sequentially without corrupting the layout", async () => {
    // Regression: concurrent resumePane calls used to stomp on each other's layout snapshot.
    const manager = makeManager();
    await manager.addPane({ cliId: "shell", title: "one" });
    await manager.addPane({ cliId: "shell", title: "two" });
    await manager.addPane({ cliId: "shell", title: "three" });
    const [a, b, c] = manager.ids();

    manager.suspendPane(a);
    manager.markExited(a);
    manager.suspendPane(b);
    manager.markExited(b);
    manager.suspendPane(c);
    manager.markExited(c);

    await manager.resumeAll();
    await vi.advanceTimersByTimeAsync(1000);

    expect(manager.specs()).toHaveLength(3);
    expect(manager.specs().every((s) => !s.suspended)).toBe(true);
    // Distinct entries in both order and layout, not collapsed to one pane.
    expect(manager.ids()).toHaveLength(3);
    expect(new Set(manager.ids()).size).toBe(3);
    expect(terminalLayoutPaneIds(manager.layoutSnapshot).sort()).toEqual([...manager.ids()].sort());
  });

  it("resumeAll reports one pane failure and continues with the remaining panes", async () => {
    const manager = makeManager();
    await manager.addPane({ cliId: "shell" });
    await manager.addPane({ cliId: "shell" });
    const [first, second] = manager.ids();
    manager.suspendPane(first);
    manager.markExited(first);
    manager.suspendPane(second);
    manager.markExited(second);
    const error = new Error("spawn failed");
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resume = vi
      .spyOn(manager, "resumePane")
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(undefined);

    await manager.resumeAll();

    expect(resume).toHaveBeenNthCalledWith(1, first);
    expect(resume).toHaveBeenNthCalledWith(2, second);
    expect(report).toHaveBeenCalledWith(`Failed to resume pane ${first}`, error);
    report.mockRestore();
  });
});
