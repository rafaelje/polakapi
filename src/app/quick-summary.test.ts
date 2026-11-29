import { describe, expect, it } from "vitest";
import { quickSummary } from "./quick-summary";

describe("quickSummary", () => {
  it("uses the last prompt sent to an agent", () => {
    const screen = [
      "> agrega gemini cli al panel de usage",
      "⏺ Write(src-tauri/src/usage/gemini_quota.rs)",
      "> ahora agrega los tests",
      "✻ Writing tests…",
      '> Try "refactor the parser"',
    ].join("\n");
    expect(quickSummary("claude", screen)).toBe("ahora agrega los tests");
    expect(quickSummary("codex", "› add tests for the session parser\n• Ran pnpm vitest")).toBe(
      "add tests for the session parser",
    );
  });

  it("uses the last command typed in a shell, skipping the empty prompt", () => {
    const screen = "~/Herd/polakapi feat-update $ pnpm dev\n  VITE ready in 412 ms\n$";
    expect(quickSummary("shell", screen)).toBe("pnpm dev");
  });

  it("returns null without a prompt and clips long ones", () => {
    expect(quickSummary("claude", "just output\nmore output")).toBeNull();
    const long = quickSummary("claude", `> ${"x".repeat(100)}`);
    expect(long?.length).toBe(60);
    expect(long?.endsWith("…")).toBe(true);
  });
});
