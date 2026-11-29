import { describe, expect, it, vi } from "vitest";

const get = vi.fn<(key: string) => Promise<unknown>>();
vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn().mockResolvedValue({ get: (key: string) => get(key) }),
}));

import { normalizeEditor, preferredEditor } from "./editor-preferences";

describe("editor preferences", () => {
  it("accepts only known editor commands", () => {
    expect(normalizeEditor("cursor")).toBe("cursor");
    expect(normalizeEditor("zeditor")).toBe("zed");
    expect(normalizeEditor("rm")).toBe("");
    expect(normalizeEditor(undefined)).toBe("");
  });

  it("returns the saved editor, or undefined for automatic", async () => {
    get.mockResolvedValueOnce("zed");
    await expect(preferredEditor()).resolves.toBe("zed");
    get.mockResolvedValueOnce("");
    await expect(preferredEditor()).resolves.toBeUndefined();
  });

  it("falls back to automatic when the store cannot be read", async () => {
    get.mockRejectedValueOnce(new Error("broken store"));
    await expect(preferredEditor()).resolves.toBeUndefined();
  });
});
