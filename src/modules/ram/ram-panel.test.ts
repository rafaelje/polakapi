import { afterEach, describe, expect, it, vi } from "vitest";
import { mountRamPanel, type RamPanelOptions } from "./ram-panel";
import { agentProcesses, entry, panes, report } from "./ram-fixtures.test-support";
import type { MemoryReport } from "./types";

const busy = (): MemoryReport =>
  report({
    terminals: [
      { ptyId: "a", cli: "claude", cwd: "/work/api", processes: agentProcesses() },
      { ptyId: "b", cli: null, cwd: "/work/site", processes: [entry("shell", "zsh", 2)] },
    ],
  });

const known = panes({
  a: { projectName: "api", cliId: "claude", title: "Fixing tests", idleMs: 2 * 3_600_000 },
});

async function mount(opts: Partial<RamPanelOptions> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const load = vi.fn(opts.load ?? (() => Promise.resolve(busy())));
  const panel = mountRamPanel(host, {
    isVisible: () => true,
    describePane: known,
    now: () => 1_800_000_000_000,
    ...opts,
    load,
  });
  panel.activate();
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  await Promise.resolve();
  return { host, panel, load };
}

const text = (host: HTMLElement, selector: string): string[] =>
  [...host.querySelectorAll(selector)].map((node) => node.textContent ?? "");

afterEach(() => {
  vi.useRealTimers();
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

describe("memory tab", () => {
  it("shows the total, the split as a bar and as figures, and each terminal", async () => {
    const { host, panel } = await mount();
    expect(host.querySelector(".ram-total")?.textContent).toBe(
      "702 MB in use by polakapi and everything running in its terminals",
    );
    expect(host.querySelector(".ram-context")?.textContent).toBe(
      "1% of this computer's 64 GB · 32 GB free",
    );
    expect(host.querySelector(".ram-overview .ram-split")?.getAttribute("aria-label")).toBe(
      "AI agents 240 MB, MCP servers 320 MB, Commands and shells 2 MB, polakapi 140 MB",
    );
    expect(text(host, ".ram-legend-row .ram-amount")).toEqual([
      "240 MB",
      "320 MB",
      "2 MB",
      "140 MB",
    ]);
    expect(text(host, ".ram-legend-row .ram-share")).toEqual(["34%", "46%", "<1%", "20%"]);
    expect(text(host, ".ram-row-label")).toEqual([
      "Claude · api",
      "Shell · site",
      "polakapi itself",
    ]);
    expect(text(host, ".ram-row-state")).toEqual(["idle 2 h", "", ""]);
    panel.dispose();
    expect(host.childElementCount).toBe(0);
  });

  it("runs a finding's action for a terminal this window owns", async () => {
    const onSuspend = vi.fn();
    const { host } = await mount({ onSuspend });
    const idle = [...host.querySelectorAll<HTMLElement>(".ram-insight")].find((item) =>
      item.textContent?.includes("has been idle"),
    );
    expect(idle?.querySelector(".ram-insight-title")?.textContent).toBe(
      "Claude · api has been idle for 2 h and holds 560 MB",
    );
    idle?.querySelector<HTMLButtonElement>(".ram-action")?.click();
    expect(onSuspend).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("leaves out actions it has no way to carry out", async () => {
    const { host } = await mount({ describePane: () => null, onSuspend: vi.fn() });
    expect(host.querySelector(".ram-action")).toBeNull();
  });

  it("opens a terminal's breakdown and keeps it open across a refresh", async () => {
    const { host, panel } = await mount();
    const row = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>(".ram-row")!;
    expect(row().getAttribute("aria-expanded")).toBe("false");
    row().click();
    expect(row().getAttribute("aria-expanded")).toBe("true");
    expect(text(host, ".ram-detail:not([hidden]) .ram-part-name")).toEqual([
      "Claude",
      "n8n-mcp",
      "plane-mcp-server",
    ]);
    expect(text(host, ".ram-detail:not([hidden]) .ram-part-note")).toEqual([
      "the agent itself",
      "MCP server · includes a 50 MB launcher",
      "MCP server",
    ]);
    await panel.refresh();
    expect(row().getAttribute("aria-expanded")).toBe("true");
  });

  it("says what went wrong and reads again on request", async () => {
    const load = vi
      .fn<() => Promise<MemoryReport>>()
      .mockRejectedValueOnce(new Error("no access"))
      .mockResolvedValue(busy());
    const { host } = await mount({ load });
    await vi.waitFor(() =>
      expect(host.querySelector(".ram-status")?.textContent).toBe(
        "Could not read memory: no access",
      ),
    );
    const retry = host.querySelector<HTMLButtonElement>(".ram-notice .ram-refresh")!;
    expect(retry.hidden).toBe(false);
    retry.click();
    await vi.waitFor(() => expect(host.querySelector(".ram-total")).not.toBeNull());
    expect(host.querySelector(".ram-status")?.textContent).toBe("");
  });

  it("leaves the page alone when a read brings the same figures", async () => {
    const { host, panel } = await mount();
    const row = host.querySelector(".ram-row");
    const legend = host.querySelector(".ram-legend");
    await panel.refresh();
    expect(host.querySelector(".ram-row")).toBe(row);
    expect(host.querySelector(".ram-legend")).toBe(legend);
  });

  it("keeps the scroll position and the focus when the figures change", async () => {
    const reports = [busy(), busy()];
    reports[1].app[0].bytes += 50 * 1024 * 1024;
    const load = vi.fn(() => Promise.resolve(reports[Math.min(load.mock.calls.length - 1, 1)]));
    const { host, panel } = await mount({ load });
    const row = host.querySelector<HTMLButtonElement>(".ram-row")!;
    row.focus();
    host.scrollTop = 180;
    const focus = vi.spyOn(HTMLElement.prototype, "focus");

    await panel.refresh();

    const again = host.querySelector<HTMLButtonElement>(".ram-row")!;
    expect(again).not.toBe(row);
    expect(document.activeElement).toBe(again);
    // Focusing without this is what made the view jump back on every read.
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(host.scrollTop).toBe(180);
    focus.mockRestore();
  });

  it("keeps the rows where they are until asked to sort them again", async () => {
    const reads = [busy(), busy()];
    reads[1].terminals[1].processes.push(entry("command", "vite", 900, "vite"));
    const load = vi.fn(() => Promise.resolve(reads[Math.min(load.mock.calls.length - 1, 1)]));
    const { host, panel } = await mount({ load });
    const labels = (): string[] => text(host, ".ram-row-label").slice(0, 2);
    expect(labels()).toEqual(["Claude · api", "Shell · site"]);
    expect(host.querySelector(".ram-heading-note")?.textContent).toBe("largest first");

    await panel.refresh();
    expect(text(host, ".ram-row .ram-amount").slice(0, 2)).toEqual(["560 MB", "902 MB"]);
    expect(labels()).toEqual(["Claude · api", "Shell · site"]);
    expect(host.querySelector(".ram-heading-note")?.textContent).toBe(
      "Refresh to sort by size again",
    );

    host.querySelector<HTMLButtonElement>('[data-ram-key="refresh"]')?.click();
    await vi.waitFor(() => expect(labels()).toEqual(["Shell · site", "Claude · api"]));
    expect(host.querySelector(".ram-heading-note")?.textContent).toBe("largest first");
  });

  it("waits while text in it is selected", async () => {
    vi.useFakeTimers();
    const load = vi.fn(() => Promise.resolve(busy()));
    const host = document.createElement("div");
    document.body.append(host);
    const panel = mountRamPanel(host, { isVisible: () => true, load, refreshMs: 1_000 });
    panel.activate();
    await vi.advanceTimersByTimeAsync(0);
    const range = document.createRange();
    range.selectNodeContents(host.querySelector(".ram-total")!);
    // A selection holds one range; an earlier test may have left its own.
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(load).toHaveBeenCalledTimes(1);
    document.getSelection()?.removeAllRanges();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(2);
    panel.dispose();
  });

  it("refreshes while it is on screen and stops once it is not", async () => {
    vi.useFakeTimers();
    let visible = true;
    const load = vi.fn(() => Promise.resolve(busy()));
    const host = document.createElement("div");
    const panel = mountRamPanel(host, { isVisible: () => visible, load, refreshMs: 1_000 });
    panel.activate();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(load).toHaveBeenCalledTimes(3);
    visible = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(3);
    visible = true;
    panel.activate();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(5);
    panel.dispose();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(5);
  });
});
