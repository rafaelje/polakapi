import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as UsagePreferences from "../settings/usage-preferences";
import type { UsageVisibility } from "../settings/usage-preferences";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  watch: vi.fn(),
  unlisten: vi.fn(),
}));
vi.mock("../settings/usage-preferences", async (original) => ({
  ...(await original<typeof UsagePreferences>()),
  loadUsageVisibility: mocks.load,
  watchUsageVisibility: mocks.watch,
}));
vi.mock("../../shared/tauri/invoke", () => ({ invoke: vi.fn() }));
vi.mock("../../shared/persistence/store", () => ({ loadLayout: vi.fn().mockResolvedValue({}) }));

import { invoke } from "../../shared/tauri/invoke";
import { mountUsageToolbar } from "./usage-toolbar";

let onChange: (value: UsageVisibility) => void;
const defaults = { claude: true, codex: true, cursor: true, agy: true };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue({ ...defaults, claude: false });
  mocks.watch.mockImplementation((callback: (value: UsageVisibility) => void) => {
    onChange = callback;
    return Promise.resolve(mocks.unlisten);
  });
  vi.mocked(invoke).mockResolvedValue({
    claudeBlock: null,
    claudeAuthoritative: null,
    codexLimits: null,
    cursorSummary: null,
    antigravitySummary: {
      available: true,
      message: null,
      tier: "Pro",
      windows: [
        { label: "Models · Five Hour Limit", kind: "5h", usedPercent: 25, resetsAt: null },
        { label: "Models · Weekly Limit", kind: "weekly", usedPercent: 40, resetsAt: null },
        { label: "Other models · Weekly Limit", kind: "weekly", usedPercent: null, resetsAt: null },
      ],
    },
  });
});

describe("usage toolbar", () => {
  it("loads visibility, applies changes live, and disposes the listener", async () => {
    const host = document.createElement("div");
    const handle = mountUsageToolbar({ host });
    await vi.waitFor(() =>
      expect(host.querySelector<HTMLButtonElement>(".usage-chip-codex")!.hidden).toBe(false),
    );
    expect(host.querySelector<HTMLButtonElement>(".usage-chip-claude")!.hidden).toBe(true);
    expect(host.querySelector(".usage-chip-agy")?.textContent).toContain("25% 5h");
    expect(host.querySelector(".usage-chip-agy")?.textContent).toContain("40% wk");
    onChange({ claude: false, codex: false, cursor: false, agy: false });
    expect(host.hidden).toBe(true);
    onChange({ ...defaults, cursor: false });
    expect(host.hidden).toBe(false);
    expect(host.querySelector<HTMLButtonElement>(".usage-chip-cursor")!.hidden).toBe(true);
    handle.dispose();
    expect(mocks.unlisten).toHaveBeenCalledOnce();
    expect(host.children).toHaveLength(0);
  });

  it("does not overwrite a settings event with an older initial read", async () => {
    let resolve!: (value: UsageVisibility) => void;
    mocks.load.mockReturnValue(
      new Promise<UsageVisibility>((done) => {
        resolve = done;
      }),
    );
    const host = document.createElement("div");
    const handle = mountUsageToolbar({ host });
    await vi.waitFor(() => expect(mocks.load).toHaveBeenCalled());
    onChange({ ...defaults, agy: false });
    resolve(defaults);
    await Promise.resolve();
    expect(host.querySelector<HTMLButtonElement>(".usage-chip-agy")!.hidden).toBe(true);
    handle.dispose();
  });
});
