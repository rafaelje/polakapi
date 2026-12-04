import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-store", () => ({ load: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(), listen: vi.fn() }));

const { applyAppearance, fontStack, normalizeAppearance } =
  await import("./appearance-preferences");

describe("conversation appearance", () => {
  it("keeps saved values inside the supported fonts and sizes", () => {
    expect(normalizeAppearance(undefined)).toEqual({ font: "system", customFont: "", size: 14 });
    expect(normalizeAppearance({ font: "comic", size: 99 })).toEqual({
      font: "system",
      customFont: "",
      size: 22,
    });
    expect(normalizeAppearance({ font: "serif", size: "9" }).size).toBe(11);
  });

  it("uses an installed font by name without letting it escape the font list", () => {
    const stack = fontStack(
      normalizeAppearance({ font: "custom", customFont: 'Inter"; color: red; } body { x: "' }),
    );
    expect(stack).toMatch(/^"Inter color: red\s+body\s+x:", -apple-system/);
    expect(stack).not.toMatch(/[;{}]/);
    expect(fontStack(normalizeAppearance({ font: "custom", customFont: "  " }))).toBe(
      fontStack(normalizeAppearance({ font: "system" })),
    );
  });

  it("scales the chat text from the 14px base", () => {
    const root = document.createElement("div");
    applyAppearance(normalizeAppearance({ font: "mono", size: 21 }), root);
    expect(root.style.getPropertyValue("--conversation-scale")).toBe("1.5");
    expect(root.style.getPropertyValue("--conversation-font")).toContain("ui-monospace");
  });
});
