import { describe, expect, it, vi } from "vitest";
import type { WorkspacesController } from "../modules/workspaces/state/workspaces-controller";
import { memoryTabOptions } from "./memory-tab";
import type { TerminalRouter } from "./terminal-router";

function setup(opts: { live?: boolean; summary?: string | null; controller?: boolean } = {}) {
  const manager = {
    projectId: "project-1",
    isLive: vi.fn(() => opts.live ?? true),
    specs: () => [{ id: "pty-1", cliId: "claude", title: "pane title" }],
    suspendPane: vi.fn(),
    setFocus: vi.fn(),
  };
  const router = {
    findPaneById: (ptyId: string) =>
      ptyId === "pty-1" ? { manager, pane: { lastActivityAt: 42 } } : null,
    summaryFor: () => opts.summary ?? null,
  } as unknown as TerminalRouter;
  const controller = {
    getState: () => ({ workspaces: [{ projects: [{ id: "project-1", name: "api" }] }] }),
    setActiveProject: vi.fn(),
  };
  const options = memoryTabOptions({
    router,
    getController: () =>
      opts.controller === false ? null : (controller as unknown as WorkspacesController),
    getLimits: () => ({ limitMb: 4_000, idleMinutes: 30 }),
  });
  return { options, manager, controller };
}

describe("memoryTabOptions", () => {
  it("describes a terminal by its project, CLI and what it is doing", () => {
    const { options } = setup({ summary: "Fixing tests" });
    expect(options.describePane?.("pty-1")).toEqual({
      projectName: "api",
      cliId: "claude",
      title: "Fixing tests",
      lastActivityAt: 42,
    });
    expect(options.limits?.()).toEqual({ limitMb: 4_000, idleMinutes: 30 });
  });

  it("falls back to the pane title and knows nothing before workspaces load", () => {
    const { options } = setup({ controller: false });
    expect(options.describePane?.("pty-1")).toMatchObject({
      projectName: null,
      title: "pane title",
    });
  });

  it("does not describe terminals of another window or that already ended", () => {
    expect(setup().options.describePane?.("elsewhere")).toBeNull();
    expect(setup({ live: false }).options.describePane?.("pty-1")).toBeNull();
  });

  it("suspends a terminal and reveals it in its project", () => {
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
      run(0);
      return 0;
    });
    const { options, manager, controller } = setup();
    options.onSuspend?.("pty-1");
    expect(manager.suspendPane).toHaveBeenCalledExactlyOnceWith("pty-1");
    options.onReveal?.("pty-1");
    expect(controller.setActiveProject).toHaveBeenCalledExactlyOnceWith("project-1");
    expect(manager.setFocus).toHaveBeenCalledExactlyOnceWith("pty-1", true);
    vi.unstubAllGlobals();
  });
});
