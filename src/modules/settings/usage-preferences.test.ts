import { beforeEach, describe, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";

const db = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), save: vi.fn() }));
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
  db.get.mockResolvedValue(undefined);
  db.set.mockResolvedValue(undefined);
  db.save.mockResolvedValue(undefined);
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

  it("persists all counters disabled and publishes only successful saves", async () => {
    const visibility = { claude: false, codex: false, cursor: false, agy: false };
    await saveUsageVisibility(visibility);
    expect(db.set).toHaveBeenCalledWith("visibility", visibility);
    expect(emit).toHaveBeenCalledWith("usage-visibility-changed", visibility);
    db.get.mockResolvedValue(visibility);
    await expect(loadUsageVisibility()).resolves.toEqual(visibility);
    vi.mocked(emit).mockClear();
    db.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(saveUsageVisibility(visibility)).rejects.toThrow("disk full");
    expect(emit).not.toHaveBeenCalled();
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
});
