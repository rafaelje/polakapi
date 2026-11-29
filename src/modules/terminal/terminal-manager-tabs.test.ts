import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { ProjectId } from "../workspaces/state/types";
import { terminalManagerFixture as fake } from "./terminal-manager.test-support";
import { TerminalManager } from "./terminal-manager";
import { layoutTerminalSplits } from "./terminal-split-layout";
import { splitFocusedTerminal } from "./terminal-splits";

function makeManager(opts?: { view?: "grid" | "tabs" }): TerminalManager {
  const manager = new TerminalManager({
    projectId: "p1" as ProjectId,
    defaultCwd: "/tmp/project",
    view: opts?.view,
  });
  onTestFinished(() => manager.dispose());
  return manager;
}

describe("TerminalManager tabs view", () => {
  beforeEach(() => {
    fake.reset();
  });

  const tabs = (manager: TerminalManager) =>
    [...manager.gridEl.querySelectorAll<HTMLElement>(".terminal-tab")].map((tab) => ({
      text: tab.textContent?.replace("×", ""),
      selected: tab.getAttribute("aria-selected") === "true",
    }));
  const visible = (manager: TerminalManager) =>
    manager.ids().filter((id) => !manager.get(id)?.el.classList.contains("is-tab-hidden"));

  it("shows one tab per pane and only the focused pane", async () => {
    const manager = makeManager({ view: "tabs" });
    await manager.addPane({ cliId: "claude" });
    await manager.addPane({ cliId: "claude" });
    await manager.addPane();
    const [first, , third] = manager.ids();

    expect(tabs(manager)).toEqual([
      { text: "Claude", selected: false },
      { text: "Claude 2", selected: false },
      { text: "Shell", selected: true },
    ]);
    expect(visible(manager)).toEqual([third]);

    manager.setFocus(first);
    expect(tabs(manager)[0].selected).toBe(true);
    expect(visible(manager)).toEqual([first]);
  });

  it("selects a pane when its tab is clicked and closes it from the tab", async () => {
    const manager = makeManager({ view: "tabs" });
    await manager.addPane({ title: "a" });
    await manager.addPane({ title: "b" });
    const [first, second] = manager.ids();
    const tabEls = () => [...manager.gridEl.querySelectorAll<HTMLElement>(".terminal-tab")];

    tabEls()[0].click();
    expect(manager.focusedPaneId).toBe(first);

    tabEls()[0].querySelector<HTMLButtonElement>(".terminal-tab-close")!.click();
    await vi.waitFor(() => expect(manager.ids()).toEqual([second]));
    expect(tabs(manager)).toHaveLength(1);
  });

  it("keeps the split layout while in tabs and restores it in the grid", async () => {
    const manager = makeManager();
    await manager.addPane({ title: "a" });
    await splitFocusedTerminal(manager, "right");
    const layout = manager.layoutSnapshot;

    manager.views.setView("tabs");
    expect(manager.views.view).toBe("tabs");
    expect(manager.gridEl.querySelector(".terminal-split")).toBeNull();
    expect(manager.layoutSnapshot).toEqual(layout);

    vi.mocked(layoutTerminalSplits).mockClear();
    manager.views.setView("grid");
    // The split renderer is mocked here; it must be asked to draw the kept layout.
    expect(layoutTerminalSplits).toHaveBeenCalledWith(
      manager.gridEl,
      layout,
      expect.any(Map),
      expect.any(Object),
    );
    expect(visible(manager)).toEqual(manager.ids());
    expect(manager.layoutSnapshot).toEqual(layout);
  });

  it("labels tabs with the terminal summary and falls back to the CLI name", async () => {
    const manager = makeManager({ view: "tabs" });
    await manager.addPane({ cliId: "claude" });
    await manager.addPane({ cliId: "claude" });
    const [first] = manager.ids();

    manager.views.setSummaryLookup((id) => (id === first ? "Running the usage tests" : null));
    expect(tabs(manager).map((tab) => tab.text)).toEqual(["Running the usage tests", "Claude 2"]);
    const tab = manager.gridEl.querySelector<HTMLElement>(".terminal-tab")!;
    expect(tab.title).toBe("Claude — Running the usage tests");

    manager.views.setSummaryLookup(null);
    expect(tabs(manager).map((tab) => tab.text)).toEqual(["Claude", "Claude 2"]);
  });
});
