import { describe, expect, it } from "vitest";
import { projectConversation } from "./conversation-screen";

const rule = "─".repeat(72);
const rows = (...lines: string[]) => lines.map((text) => ({ text }));

describe("Antigravity conversation", () => {
  it("projects the native prompt and unmarked reply without the banner or tip", () => {
    const screen = rows(
      "Antigravity CLI 1.5.25",
      rule,
      "> Reply only with: chat test",
      "",
      "  chat test",
      "└ Tip: Use /feedback to share your experience with the team.",
      rule,
      "> ",
      rule,
      "? for shortcuts    auto · Gemini 4 Carbon · medium",
    );
    expect(projectConversation("agy", screen, 7, 2)).toEqual({
      turns: [
        { role: "user", text: "Reply only with: chat test" },
        { role: "assistant", text: "chat test" },
      ],
      input: "ready",
    });
  });

  it("keeps multiline messages and reports generation", () => {
    const screen = rows(
      "> Explain",
      "  this file",
      "",
      "  First paragraph.",
      "",
      "  Second paragraph.",
      "⣷  Generating...",
      rule,
      "> ",
      rule,
      "esc to cancel    auto · Gemini 4 Carbon · medium",
    );
    expect(projectConversation("agy", screen, 8, 2)).toEqual({
      turns: [
        { role: "user", text: "Explain\nthis file" },
        { role: "assistant", text: "First paragraph.\n\nSecond paragraph." },
      ],
      input: "ready",
      working: true,
    });
  });

  it("blocks sending over a native draft, picker, or permission screen", () => {
    expect(projectConversation("agy", rows(rule, "> unsent", rule), 1, 8).input).toBe(
      "terminal-draft",
    );
    expect(projectConversation("agy", rows(rule, "> ", "  second line", rule), 2, 8).input).toBe(
      "terminal-draft",
    );
    expect(
      projectConversation("agy", rows(rule, "> ", rule, "↑/↓ Navigate · enter Select"), 1, 2).input,
    ).toBe("unavailable");
    expect(
      projectConversation("agy", rows("Allow this command?", "> 1. Allow", "  2. Deny"), 1, 2)
        .input,
    ).toBe("unavailable");
  });
});
