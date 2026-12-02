import { describe, expect, it } from "vitest";
import {
  ConversationViewport,
  conversationInput,
  projectConversation,
} from "./conversation-screen";
import { appendConversationEvents, withLiveTurns } from "./conversation-history";

const rule = "─".repeat(72);
const rows = (...lines: string[]) => lines.map((text) => ({ text }));

describe("agent conversation projection", () => {
  it("keeps multiline messages, Codex tool activity and an unmarked reply", () => {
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
        { role: "tool", text: "Explored", detail: "Read app.ts" },
        { role: "assistant", text: "It starts the app." },
      ],
      input: "ready",
    });
  });

  it("shows Claude tool calls and their output above the native prompt", () => {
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
        { role: "tool", text: "Bash(wc -l file)", detail: "18 file" },
        { role: "assistant", text: "18 lines." },
      ],
      input: "ready",
      footer: { access: "auto" },
    });
  });

  it("keeps Claude's folded activity summary separate from the user prompt", () => {
    const screen = rows(
      "❯ Read the note",
      "  Thought for 1s, read 1 file",
      "⏺ Green.",
      rule,
      "❯",
      rule,
    );
    expect(projectConversation("claude", screen, 4, 2).turns).toEqual([
      { role: "user", text: "Read the note" },
      { role: "activity", text: "Thought for 1s, read 1 file" },
      { role: "assistant", text: "Green." },
    ]);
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

  it("retains a transient Codex reasoning heading after the tool and final answer arrive", () => {
    const viewport = new ConversationViewport();
    const read = (...lines: string[]) =>
      projectConversation(
        "codex",
        rows(...lines, "›", "? for shortcuts"),
        lines.length,
        2,
        viewport,
      );
    read("› Check", "• Working (0s • esc to interrupt)");
    read("› Check", "• Checking the local note (1s • esc to interrupt)");
    const completed = read("› Check", "• Explored", "  └ Read note.txt", "• It is green.");
    expect(completed.turns.map((turn) => [turn.role, turn.text])).toEqual([
      ["user", "Check"],
      ["reasoning", "Checking the local note"],
      ["tool", "Explored"],
      ["assistant", "It is green."],
    ]);
  });

  it("merges persisted and live activity in order and updates the correct parallel call", () => {
    const saved = appendConversationEvents(
      [],
      [
        { role: "user", text: "Read" },
        { role: "tool", text: "Read", callId: "a", detail: "a.txt" },
        { role: "tool", text: "Read", callId: "b", detail: "b.txt" },
      ],
    );
    const updated = appendConversationEvents(saved, [
      { role: "tool-result", text: "missing", callId: "b", failed: true },
      { role: "tool-result", text: "green", callId: "a" },
      { role: "assistant", text: "**Green**" },
    ]);
    expect(updated[1].output).toBe("green");
    expect(updated[2]).toMatchObject({ output: "missing", failed: true });
    const merged = withLiveTurns(updated, [
      { role: "user", text: "Read" },
      { role: "reasoning", text: "Checking" },
      { role: "tool", text: "Read(a.txt)" },
      { role: "activity", text: "Read 1 file" },
      { role: "assistant", text: "Green" },
    ]);
    expect(merged.map((t) => t.text)).toEqual(["Read", "Checking", "Read", "Read", "**Green**"]);
  });

  it("submits multiline text as one paste followed by one Enter", () => {
    const input = conversationInput("one\r\ntwo\x1b[201~\x03");
    expect(input).toBe("\x1b[200~one\ntwo[201~\x1b[201~\r");
    expect(() => conversationInput("\x00\x04")).toThrow();
  });
});
