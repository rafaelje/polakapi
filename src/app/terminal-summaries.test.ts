import { describe, expect, it, vi } from "vitest";
import { TerminalSummaries, type LivePaneInfo } from "./terminal-summaries";
import type { ProjectId } from "../modules/workspaces/state/types";

const P1 = "p1" as ProjectId;

function setup(panes: LivePaneInfo[]) {
  let now = 1_000_000;
  const screens = new Map<string, string>();
  const summarize = vi.fn((_terminal: string, screen: string) =>
    Promise.resolve(`summary of ${screen}`),
  );
  const service = new TerminalSummaries(
    {
      livePanes: () => panes,
      readScreen: (paneId) => screens.get(paneId) ?? null,
      summarize,
      now: () => now,
    },
    { settleMs: 4_000, minIntervalMs: 120_000, failureBackoffMs: 600_000 },
  );
  const advance = (ms: number) => {
    now += ms;
  };
  return { service, screens, summarize, advance };
}

describe("TerminalSummaries", () => {
  it("lists live terminals in pane order with a fallback label", () => {
    const { service } = setup([
      { paneId: "b", projectId: P1, cliId: "claude", index: 2 },
      { paneId: "a", projectId: P1, index: 1 },
    ]);
    service.sync();
    expect(service.itemsFor(P1).map((i) => [i.paneId, i.cliId, i.label, i.summary])).toEqual([
      ["a", "shell", "Local terminal", null],
      ["b", "claude", "Claude", null],
    ]);
  });

  it("summarizes once the output settles and not again before the interval", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, cliId: "codex", index: 1 },
    ]);
    service.sync();
    screens.set("a", "running tests");
    service.noteOutput("a");

    await service.tick();
    expect(summarize).not.toHaveBeenCalled();

    advance(4_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledWith("the OpenAI Codex agent CLI", "running tests");
    expect(service.itemsFor(P1)[0].summary).toBe("summary of running tests");

    screens.set("a", "tests passed");
    service.noteOutput("a");
    advance(10_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledTimes(1);

    advance(120_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(service.itemsFor(P1)[0].summary).toBe("summary of tests passed");
  });

  it("does not resend an unchanged screen", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, index: 1 },
    ]);
    service.sync();
    screens.set("a", "$ ls");
    advance(5_000);
    await service.tick();
    service.noteOutput("a");
    advance(200_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("backs off after a failure and keeps the terminal pending a retry", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, index: 1 },
    ]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    summarize.mockRejectedValueOnce(new Error("claude not found"));
    service.sync();
    screens.set("a", "$ make");
    advance(5_000);
    await service.tick();
    advance(200_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledTimes(1);
    advance(600_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("resets the summary when a pane switches CLI and drops closed panes", async () => {
    const panes: LivePaneInfo[] = [{ paneId: "a", projectId: P1, cliId: "claude", index: 1 }];
    const { service, screens, advance } = setup(panes);
    const changes: ProjectId[] = [];
    service.on((projectId) => changes.push(projectId));
    service.sync();
    screens.set("a", "editing files");
    advance(5_000);
    await service.tick();
    expect(service.itemsFor(P1)[0].summary).not.toBeNull();

    panes[0] = { paneId: "a", projectId: P1, cliId: "gemini", index: 1 };
    service.sync();
    expect(service.itemsFor(P1)[0]).toMatchObject({ cliId: "gemini", summary: null });

    panes.length = 0;
    service.sync();
    expect(service.itemsFor(P1)).toEqual([]);
    expect(changes.length).toBeGreaterThan(2);
  });

  it("marks a terminal working only after confirmed output, then clears it", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { service } = setup([
        { paneId: "a", projectId: P1, cliId: "claude", index: 1 },
        { paneId: "b", projectId: P1, index: 2 },
      ]);
      service.sync();
      service.noteOutput("a");
      expect(service.itemsFor(P1)[0].working).toBe(false);

      vi.advanceTimersByTime(300);
      service.noteOutput("a");
      expect(service.itemsFor(P1).map((item) => item.working)).toEqual([true, false]);

      vi.advanceTimersByTime(3_100);
      expect(service.itemsFor(P1)[0].working).toBe(false);
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks a terminal's bell until it is cleared", () => {
    const { service } = setup([{ paneId: "a", projectId: P1, index: 1 }]);
    const changes: ProjectId[] = [];
    service.on((projectId) => changes.push(projectId));
    service.sync();
    service.setAttention("a", true);
    expect(service.itemsFor(P1)[0].attention).toBe(true);
    service.setAttention("a", true);
    service.setAttention("a", false);
    expect(service.itemsFor(P1)[0].attention).toBe(false);
    expect(changes).toHaveLength(3);
  });

  it("hides summaries and stops calling while disabled", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, index: 1 },
    ]);
    service.sync();
    screens.set("a", "$ npm start");
    advance(5_000);
    await service.tick();
    service.setEnabled(false);
    expect(service.itemsFor(P1)[0].summary).toBeNull();
    screens.set("a", "server ready");
    service.noteOutput("a");
    advance(200_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledTimes(1);
  });
});
