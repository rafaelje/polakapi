import { describe, expect, it, vi } from "vitest";
import { TerminalSummaries, type LivePaneInfo, type SummaryRequest } from "./terminal-summaries";
import type { ProjectId } from "../modules/workspaces/state/types";

const P1 = "p1" as ProjectId;

function setup(panes: LivePaneInfo[]) {
  let now = 1_000_000;
  const screens = new Map<string, string>();
  const summarize = vi.fn((request: SummaryRequest) =>
    Promise.resolve(`summary of ${request.screen}`),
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
    expect(summarize).toHaveBeenCalledWith({
      paneId: "a",
      terminal: "the OpenAI Codex agent CLI",
      screen: "running tests",
      latestRequest: null,
    });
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

  it("looks up one terminal's summary for its tab", async () => {
    const { service, screens, advance } = setup([{ paneId: "a", projectId: P1, index: 1 }]);
    service.sync();
    expect(service.summaryFor("a")).toBeNull();
    screens.set("a", "$ pnpm dev");
    advance(5_000);
    await service.tick();
    expect(service.summaryFor("a")).toBe("summary of $ pnpm dev");
    service.setEnabled(false);
    expect(service.summaryFor("a")).toBeNull();
    expect(service.summaryFor("missing")).toBeNull();
  });

  it("shows an instant label from the screen until the AI summary arrives", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, cliId: "claude", index: 1 },
    ]);
    service.sync();
    screens.set("a", "> agrega los tests del parser\n⏺ Write(parser.test.ts)");
    service.noteOutput("a");

    await service.tick();
    expect(summarize).not.toHaveBeenCalled();
    expect(service.itemsFor(P1)[0]).toMatchObject({
      summary: "agrega los tests del parser",
      provisional: true,
    });
    expect(service.summaryFor("a")).toBe("agrega los tests del parser");

    advance(4_000);
    await service.tick();
    expect(service.itemsFor(P1)[0].provisional).toBe(false);
  });

  it("sends the latest request read off the screen with the summary request", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, cliId: "claude", index: 1 },
    ]);
    service.sync();
    screens.set("a", "> cuenta las lineas de php\n⏺ Bash(wc -l resources/js/app.tsx)");
    advance(5_000);
    await service.tick();
    expect(summarize).toHaveBeenCalledWith(
      expect.objectContaining({ paneId: "a", latestRequest: "cuenta las lineas de php" }),
    );
  });

  it("summarizes a terminal with non-stop output without waiting for it to finish", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, cliId: "claude", index: 1 },
    ]);
    service.sync();
    screens.set("a", "streaming");
    for (let second = 0; second < 7; second += 1) {
      advance(1_000);
      service.noteOutput("a");
      await service.tick();
    }
    expect(summarize).not.toHaveBeenCalled();
    advance(1_000);
    service.noteOutput("a");
    await service.tick();
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("refines a busy terminal sooner at first, then every interval", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, index: 1 },
    ]);
    service.sync();
    let n = 0;
    const output = async (ms: number) => {
      advance(ms);
      screens.set("a", `line ${(n += 1)}`);
      service.noteOutput("a");
      await service.tick();
    };
    await output(8_000);
    expect(summarize).toHaveBeenCalledTimes(1);
    await output(20_000);
    expect(summarize).toHaveBeenCalledTimes(1);
    await output(10_000);
    expect(summarize).toHaveBeenCalledTimes(2);
    await output(50_000);
    expect(summarize).toHaveBeenCalledTimes(2);
    await output(10_000);
    expect(summarize).toHaveBeenCalledTimes(3);
  });

  it("switches the title as soon as the user changes topic and summarizes the new one", async () => {
    const { service, screens, summarize, advance } = setup([
      { paneId: "a", projectId: P1, cliId: "claude", index: 1 },
    ]);
    service.sync();
    screens.set("a", "> cuenta las lineas de php\n⏺ 426,694 líneas de PHP");
    advance(5_000);
    await service.tick();
    expect(service.itemsFor(P1)[0]).toMatchObject({
      summary: "summary of > cuenta las lineas de php\n⏺ 426,694 líneas de PHP",
      provisional: false,
    });
    for (let i = 0; i < 3; i += 1) {
      advance(60_000);
      screens.set("a", `> cuenta las lineas de php\n⏺ refine ${i}`);
      service.noteOutput("a");
      advance(5_000);
      await service.tick();
    }
    const callsBefore = summarize.mock.calls.length;

    advance(1_000);
    screens.set("a", "> cuenta las lineas de php\n⏺ ok\n> ahora revisa los tests de pagos");
    service.noteOutput("a");
    await service.tick();
    expect(service.itemsFor(P1)[0]).toMatchObject({
      summary: "ahora revisa los tests de pagos",
      provisional: true,
    });

    advance(15_000);
    await service.tick();
    expect(summarize.mock.calls.length).toBe(callsBefore + 1);
    expect(service.itemsFor(P1)[0].provisional).toBe(false);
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
