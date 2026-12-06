import { beforeEach, describe, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";

const state = vi.hoisted(() => ({
  cache: new Map<string, unknown>(),
  disk: null as Map<string, unknown> | null,
}));
const db = vi.hoisted(() => ({
  get: vi.fn((key: string) => Promise.resolve(state.cache.get(key))),
  set: vi.fn((key: string, value: unknown) => {
    state.cache.set(key, value);
    return Promise.resolve();
  }),
  delete: vi.fn((key: string) => Promise.resolve(state.cache.delete(key))),
  reload: vi.fn(() => {
    if (!state.disk) return Promise.reject(new Error("ENOENT"));
    state.cache = new Map(state.disk);
    return Promise.resolve();
  }),
  save: vi.fn(() => {
    state.disk = new Map(state.cache);
    return Promise.resolve();
  }),
}));
vi.mock("@tauri-apps/plugin-store", () => ({ load: vi.fn().mockResolvedValue(db) }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(), listen: vi.fn() }));

import {
  loadUsageVisibility,
  normalizeUsageVisibility,
  saveUsageVisibility,
} from "./usage-preferences";
import { mountUsageSection } from "./usage-section";

beforeEach(() => {
  vi.clearAllMocks();
  state.cache.clear();
  state.disk = null;
  vi.mocked(emit).mockResolvedValue(undefined);
});

describe("usage counter preferences", () => {
  it("defaults new providers to visible and preserves explicit false values", () => {
    expect(normalizeUsageVisibility({ claude: false, agy: false, cursor: "no" })).toEqual({
      claude: false,
      codex: true,
      cursor: true,
      agy: false,
    });
    expect(normalizeUsageVisibility(null)).toEqual({
      claude: true,
      codex: true,
      cursor: true,
      agy: true,
    });
  });

  it("persists all counters disabled and restores cached state when save fails", async () => {
    const allHidden = { claude: false, codex: false, cursor: false, agy: false };
    const allVisible = { claude: true, codex: true, cursor: true, agy: true };

    db.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(saveUsageVisibility(allHidden)).rejects.toThrow("disk full");
    expect(emit).not.toHaveBeenCalled();
    await expect(loadUsageVisibility()).resolves.toEqual(allVisible);

    await saveUsageVisibility(allHidden);
    expect(db.set).toHaveBeenCalledWith("visibility", allHidden);
    expect(emit).toHaveBeenCalledWith("usage-visibility-changed", allHidden);
    await expect(loadUsageVisibility()).resolves.toEqual(allHidden);

    vi.mocked(emit).mockClear();
    db.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(saveUsageVisibility(allVisible)).rejects.toThrow("disk full");
    expect(db.reload).toHaveBeenCalledWith({ ignoreDefaults: true });
    expect(emit).not.toHaveBeenCalled();
    await expect(loadUsageVisibility()).resolves.toEqual(allHidden);
  });

  it("disables controls while saving and reverts a failed change", async () => {
    const group = document.createElement("div");
    document.body.replaceChildren(group);
    const onError = vi.fn();
    await mountUsageSection(group, onError, vi.fn());
    const toggle = group.querySelector<HTMLInputElement>(
      '[aria-label="Antigravity usage counter"]',
    )!;
    db.save.mockRejectedValueOnce(new Error("disk full"));
    toggle.click();
    expect(toggle.disabled).toBe(true);
    await vi.waitFor(() => {
      expect(toggle.disabled).toBe(false);
      expect(toggle.checked).toBe(true);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("Could not save"));
    });
    toggle.click();
    await vi.waitFor(() =>
      expect(emit).toHaveBeenCalledWith("usage-visibility-changed", {
        claude: true,
        codex: true,
        cursor: true,
        agy: false,
      }),
    );
  });

  it("keeps persisted toggle state when event broadcast fails after save", async () => {
    const group = document.createElement("div");
    document.body.replaceChildren(group);
    const onError = vi.fn();
    await mountUsageSection(group, onError, vi.fn());
    const toggle = group.querySelector<HTMLInputElement>(
      '[aria-label="Antigravity usage counter"]',
    )!;
    vi.mocked(emit).mockRejectedValueOnce(new Error("event bus unavailable"));
    toggle.click();
    await vi.waitFor(() => {
      expect(toggle.disabled).toBe(false);
      expect(toggle.checked).toBe(false);
    });
    expect(onError).not.toHaveBeenCalled();
    await expect(loadUsageVisibility()).resolves.toEqual({
      claude: true,
      codex: true,
      cursor: true,
      agy: false,
    });
  });
});
