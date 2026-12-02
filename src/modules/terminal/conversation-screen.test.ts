import { describe, expect, it } from "vitest";
import {
  ConversationViewport,
  conversationInput,
  projectConversation,
} from "./conversation-screen";
import { withLiveTurns } from "./claude-conversation-history";

const rule = "─".repeat(72);
const rows = (...lines: string[]) => lines.map((text) => ({ text }));

describe("agent conversation projection", () => {
  it("keeps multiline messages, filters tool output and reads an unmarked Codex reply", () => {
    const screen = rows(
      "› Explain",
      "",
      "  this file",
      "• Explored",
      "  └ Read app.ts",
      "  It starts the app.",
      "  Worked for <1s • 10:00 PM",
      "",
      "› Ask Codex to do anything",
      "? for shortcuts",
    );
    expect(projectConversation("codex", screen, 8, 2)).toEqual({
      turns: [
        { role: "user", text: "Explain\n\nthis file" },
        { role: "assistant", text: "It starts the app." },
      ],
      input: "ready",
    });
  });

  it("excludes Claude's suggested prompt, status and tool blocks", () => {
    const screen = rows(
      "❯ How many?",
      "⏺ Bash(wc -l file)",
      "  ⎿  18 file",
      "⏺ 18 lines.",
      "✻ Sautéed for 5s · done 10:00 PM",
      rule,
      '❯ Try "fix tests"',
      rule,
      "auto mode on",
    );
    expect(projectConversation("claude", screen, 6, 2)).toEqual({
      turns: [
        { role: "user", text: "How many?" },
        { role: "assistant", text: "18 lines." },
      ],
      input: "ready",
    });
  });

  it("does not submit into a terminal draft, picker, or sign-in screen", () => {
    expect(
      projectConversation("codex", rows("› Existing draft", "? for shortcuts"), 0, 2).input,
    ).toBe("terminal-draft");
    expect(projectConversation("claude", rows(rule, "❯ Existing draft", rule), 1, 7).input).toBe(
      "terminal-draft",
    );
    expect(
      projectConversation("codex", rows("Select an option", "› 1. Yes, proceed"), 1, 2).input,
    ).toBe("unavailable");
    expect(projectConversation("claude", rows("Sign in to continue"), 0, 0).input).toBe(
      "unavailable",
    );
  });

  it("keeps the start of turns scrolling off the alternate screen and resets on a new chat", () => {
    const history = new ConversationViewport();
    const read = (...lines: string[]) =>
      projectConversation(
        "codex",
        rows(...lines, "›", "? for shortcuts"),
        lines.length,
        2,
        history,
      );
    read("› First?", "• First answer.", "", "› Second?", "• Part one");
    read("› Second?", "• Part one", "  part two");
    const latest = read("  part two", "  part three", "› Third?", "• Yes.");
    expect(latest.turns.map((t) => t.text)).toEqual([
      "First?",
      "First answer.",
      "Second?",
      "Part one\npart two\npart three",
      "Third?",
      "Yes.",
    ]);
    expect(read("  >_ OpenAI Codex (v0.172.0)").turns).toEqual([]);
  });

  it("preserves the exact saved Markdown while a later turn streams", () => {
    const saved = [
      { role: "user", text: "First" },
      { role: "assistant", text: "**One**" },
    ] as const;
    const live = [
      { role: "user", text: "First" },
      { role: "assistant", text: "One" },
      { role: "user", text: "Second" },
      { role: "assistant", text: "Two…" },
    ] as const;
    expect(withLiveTurns([...saved], [...live])).toEqual([...saved, ...live.slice(2)]);
  });

  it("submits multiline text as one paste followed by one Enter", () => {
    const input = conversationInput("one\r\ntwo\x1b[201~\x03");
    expect(input).toBe("\x1b[200~one\ntwo[201~\x1b[201~\r");
    expect(() => conversationInput("\x00\x04")).toThrow();
  });
});
