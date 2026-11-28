import { describe, expect, it, vi } from "vitest";
import {
  mountProjectTerminals,
  terminalItemState,
  type ProjectTerminalItem,
} from "./project-terminals";
import type { ProjectId } from "../state/types";

const P1 = "p1" as ProjectId;

function projectRow(projectId: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "ws-project-row";
  row.dataset.projectId = projectId;
  const label = document.createElement("div");
  label.className = "ws-project-label";
  row.append(label);
  return row;
}

function setup(items: ProjectTerminalItem[]) {
  const root = document.createElement("div");
  document.body.append(root);
  root.append(projectRow(P1));
  const listeners = new Set<(projectId: ProjectId) => void>();
  const onSelect = vi.fn();
  const dispose = mountProjectTerminals({
    root,
    source: {
      itemsFor: (projectId) => (projectId === P1 ? items : []),
      on: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    onSelect,
  });
  const notify = () => listeners.forEach((listener) => listener(P1));
  return { root, onSelect, dispose, notify };
}

describe("terminalItemState", () => {
  it("ranks attention over running over ready", () => {
    const base = { paneId: "a", cliId: "claude", label: "Claude", summary: null, pending: false };
    expect(terminalItemState({ ...base, working: true, attention: true })).toBe("attention");
    expect(terminalItemState({ ...base, working: true, attention: false })).toBe("working");
    expect(terminalItemState({ ...base, working: false, attention: false })).toBe("ready");
  });
});

describe("mountProjectTerminals", () => {
  it("renders one indented item per terminal with its CLI logo and summary", () => {
    const { root } = setup([
      {
        paneId: "a",
        cliId: "claude",
        label: "Claude",
        summary: "Fixing the usage chart",
        pending: false,
        working: true,
        attention: false,
      },
      {
        paneId: "b",
        cliId: "shell",
        label: "Local terminal",
        summary: null,
        pending: false,
        working: false,
        attention: false,
      },
    ]);
    const items = [...root.querySelectorAll<HTMLElement>(".ws-terminal-item")];
    expect(items.map((item) => item.textContent)).toEqual([
      "Fixing the usage chart",
      "Local terminal",
    ]);
    expect(items[0].querySelector(".cli-logo--claude")).not.toBeNull();
    expect(items[1].querySelector(".cli-logo--shell")).not.toBeNull();
    expect(items[1].querySelector(".is-fallback")).not.toBeNull();
    expect(root.querySelector(".ws-project-row")?.classList.contains("has-terminals")).toBe(true);
    expect(items.map((item) => item.dataset.state)).toEqual(["working", "ready"]);
    expect(items.every((item) => item.querySelector(".ws-terminal-status"))).toBe(true);
  });

  it("updates in place and re-attaches after the panel re-renders its rows", async () => {
    const items: ProjectTerminalItem[] = [
      {
        paneId: "a",
        cliId: "codex",
        label: "Codex",
        summary: null,
        pending: true,
        working: false,
        attention: false,
      },
    ];
    const { root, notify } = setup(items);
    items[0] = {
      ...items[0],
      summary: "Adding parser tests",
      pending: false,
      working: false,
      attention: false,
    };
    notify();
    expect(root.querySelector(".ws-terminal-summary")?.textContent).toBe("Adding parser tests");

    root.replaceChildren(projectRow(P1));
    await vi.waitFor(() =>
      expect(root.querySelector(".ws-terminal-summary")?.textContent).toBe("Adding parser tests"),
    );
  });

  it("focuses the clicked terminal after the row activates the project", async () => {
    const { root, onSelect } = setup([
      {
        paneId: "a",
        cliId: "gemini",
        label: "Gemini",
        summary: "Reviewing PR",
        pending: false,
        working: false,
        attention: false,
      },
    ]);
    root.querySelector<HTMLElement>(".ws-terminal-item")!.click();
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalledWith(P1, "a"));
  });
});
