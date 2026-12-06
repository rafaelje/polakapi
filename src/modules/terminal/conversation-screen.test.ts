import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import {
  ConversationViewport,
  conversationInput,
  projectConversation,
  readConversation,
  ScrollbackRows,
} from "./conversation-screen";
import { appendConversationEvents, withLiveTurns } from "./conversation-history";

const rule = "─".repeat(72);
const rows = (...lines: string[]) => lines.map((text) => ({ text }));

describe("agent conversation projection", () => {
  it("reads context left or used only from the Codex footer", () => {
    for (const [line, expected] of [
      ["81% context left", 19],
      ["context 68% used", 68],
      ["context 900% used", undefined],
    ] as const) {
      const screen = rows("› Explain 98% context left", "• Context 76% used", "›", line);
      expect(projectConversation("codex", screen, 2, 2).contextPercent).toBe(expected);
    }
  });
  it("keeps the native footer measurement while editing a Codex draft", () => {
    const draft = rows("› Check context 75% used", "  context 99% used", "  81% context left");
    expect(projectConversation("codex", draft, 1, 8)).toMatchObject({
      input: "terminal-draft",
      contextPercent: 19,
    });
    draft[2].text = "  gpt-5.4 · context 42% used";
    expect(projectConversation("codex", draft, 0, 3).contextPercent).toBe(42);
    for (const last of ["? for shortcuts", "explain 81% context left"]) {
      draft[2].text = last;
      expect(projectConversation("codex", draft, 0, 3).contextPercent).toBeUndefined();
    }
    draft[2] = { text: "context 88% used" };
    expect(projectConversation("codex", draft, 2, 10).contextPercent).toBeUndefined();
    expect(
      projectConversation("codex", [...draft.slice(0, 2), { ...draft[2], wrapped: true }], 0, 3)
        .contextPercent,
    ).toBeUndefined();
  });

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

  it("drops the background padding agents paint after a sent prompt", () => {
    const pad = " ".repeat(90);
    const claude = projectConversation(
      "claude",
      rows("❯ Make it smooth" + pad, "  and fast" + pad, "⏺ On it.", rule, "❯", rule),
      4,
      2,
    );
    expect(claude.turns[0]).toEqual({ role: "user", text: "Make it smooth\nand fast" });
    const codex = projectConversation(
      "codex",
      rows("› Make it smooth" + pad, "• On it.", "", "›", "? for shortcuts"),
      3,
      2,
    );
    expect(codex.turns[0]).toEqual({ role: "user", text: "Make it smooth" });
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

  it("shows a repeated prompt and its new reply before the transcript records them", () => {
    const check = { role: "user" as const, text: "Check" };
    const green = { role: "assistant" as const, text: "Green" };
    const blue = { role: "assistant" as const, text: "Blue" };
    expect(withLiveTurns([check, green], [check, green, check, blue])).toEqual([
      check,
      green,
      check,
      blue,
    ]);
    expect(withLiveTurns([check, green, check], [check, green, check, blue])).toEqual([
      check,
      green,
      check,
      blue,
    ]);
    expect(withLiveTurns([check, green], [check, green, check, blue], true)).toEqual([
      check,
      green,
      check,
      blue,
    ]);
  });

  it("keeps newer live turns when the last saved prompt has scrolled out of the terminal", () => {
    const saved = [
      { role: "user" as const, text: "Check" },
      { role: "assistant" as const, text: "Green" },
    ];
    const explain = { role: "user" as const, text: "Explain" };
    const reply = { role: "assistant" as const, text: "It starts the app" };
    expect(withLiveTurns(saved, [{ role: "assistant", text: "en" }, explain, reply])).toEqual([
      ...saved,
      explain,
      reply,
    ]);
    expect(withLiveTurns(saved, [{ role: "user", text: "Check" }])).toEqual(saved);
    expect(withLiveTurns(saved, [{ role: "assistant", text: "tail" }])).toEqual(saved);
    const history = [explain, { role: "assistant" as const, text: "Earlier answer" }, ...saved];
    expect(withLiveTurns(history, [explain, reply])).toEqual([...history, explain, reply]);
  });

  it("recognizes a prompt the terminal shows as a paste or image placeholder", () => {
    const prompt = {
      role: "user" as const,
      text: "[Image #3] why is this red?\n\n[Image: source: /tmp/3.png]",
    };
    const pasted = { role: "user" as const, text: "line one\nline two\nline three\nfix it" };
    const answer = { role: "assistant" as const, text: "Because" };
    expect(
      withLiveTurns(
        [prompt, answer],
        [{ role: "user", text: "[Image #3] why is this red?" }, answer],
      ),
    ).toEqual([prompt, answer]);
    expect(
      withLiveTurns(
        [pasted, answer],
        [{ role: "user", text: "[Pasted text #1 +3 lines] fix it" }, answer],
      ),
    ).toEqual([pasted, answer]);
  });

  it("matches several pasted blocks in order without slowing down on a mismatch", () => {
    const answer = { role: "assistant" as const, text: "Merged" };
    const saved = { role: "user" as const, text: "compare\na1\na2\nwith\nb1\nb2\nplease" };
    const shown = {
      role: "user" as const,
      text: "compare [Pasted text #1 +2 lines] with [Pasted text #2 +2 lines] please",
    };
    expect(withLiveTurns([saved, answer], [shown, answer])).toEqual([saved, answer]);
    const many = Array.from({ length: 40 }, (_, i) => `[Pasted text #${i} +1 lines] x`).join(" ");
    const long = { role: "user" as const, text: "x ".repeat(4000) + "\n".repeat(40) + "y" };
    const started = performance.now();
    withLiveTurns([long, answer], [{ role: "user", text: many }, answer]);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("does not let a reply made only of markup stand in for another reply", () => {
    const turn = (role: "user" | "assistant", text: string) => ({ role, text });
    const saved = [
      turn("user", "Q"),
      turn("assistant", "X"),
      turn("user", "B"),
      turn("assistant", "Blue"),
      turn("user", "A"),
      turn("assistant", "***"),
      turn("user", "B"),
      turn("assistant", "Green"),
    ];
    const live = [
      ...saved.slice(0, 6),
      { role: "activity" as const, text: "Read 1 file" },
      ...saved.slice(6),
    ];
    for (const structured of [false, true]) {
      const prompts = withLiveTurns(saved, live, structured)
        .filter((t) => t.role === "user")
        .map((t) => t.text);
      expect(prompts).toEqual(["Q", "B", "A", "B"]);
    }
  });

  it("needs more than a placeholder to match a prompt that is only pasted text", () => {
    const check = { role: "user" as const, text: "Check" };
    const green = { role: "assistant" as const, text: "Green" };
    const shown = { role: "user" as const, text: "[Pasted text #1 +3 lines]" };
    const blue = { role: "assistant" as const, text: "Blue" };
    expect(withLiveTurns([check, green], [shown, blue])).toEqual([check, green, shown, blue]);

    const pasted = { role: "user" as const, text: "one\ntwo\nthree\nfour" };
    const saved = [pasted, { role: "assistant" as const, text: "Read it" }];
    expect(withLiveTurns(saved, [shown, { role: "assistant", text: "Read it" }])).toEqual(saved);
    expect(
      withLiveTurns(saved, [{ role: "user", text: "[Pasted text #2 +3 lines]" }, blue]),
    ).toEqual([...saved, { role: "user", text: "[Pasted text #2 +3 lines]" }, blue]);
  });

  it("tells Claude's dimmed placeholder apart from a draft with the same words", async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 60, rows: 6 });
    const show = (prompt: string) =>
      new Promise<void>((done) =>
        term.write(
          "\x1b[?2004h\x1b[2J\x1b[H" +
            ["⏺ Done.", rule.slice(0, 40), prompt, rule.slice(0, 40), "auto mode on"].join("\r\n") +
            "\x1b[3;3H",
          done,
        ),
      );
    await show('❯ \x1b[7mT\x1b[0m\x1b[2mry "fix tests"\x1b[0m');
    expect(readConversation(term, "claude").input).toBe("ready");
    await show('❯ Try "fix tests"');
    expect(readConversation(term, "claude").input).toBe("terminal-draft");
    term.dispose();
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

  it("stitches scrolled screens by a unique anchor without duplicating overlays or spinners", () => {
    const viewport = new ConversationViewport();
    const text = (rows: { text: string }[]) => rows.map((row) => row.text);
    const page = (from: number, spinner: string) => [
      ...Array.from({ length: 6 }, (_, i) => `  line ${from + i}`),
      `  ${spinner} Thinking… (esc to interrupt)`,
    ];
    viewport.update(rows(...page(0, "✻")));
    expect(text(viewport.update(rows(...page(2, "✶"))))).toEqual([
      "  line 0",
      "  line 1",
      ...page(2, "✶"),
    ]);
    const overlay = rows("  Do you want to proceed?", "  1. Yes", "  2. No");
    viewport.update(overlay);
    expect(text(viewport.update(rows(...page(2, "✢"))))).toEqual([
      "  line 0",
      "  line 1",
      ...page(2, "✢"),
    ]);
    const repeated = rows("  ok", "  ok", "  ok", "  ok");
    viewport.update(repeated);
    expect(text(viewport.update(rows("  ok", "  ok", "  ok", "  ok", "  ok")))).toEqual([
      "  line 0",
      "  line 1",
      "  ok",
      "  ok",
      "  ok",
      "  ok",
      "  ok",
    ]);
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

describe("ScrollbackRows", () => {
  const write = (term: Terminal, data: string) =>
    new Promise<void>((done) => term.write(data, done));
  const lines = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => `line ${from + i}`).join("\r\n") + "\r\n";

  it("matches a full read while the buffer trims, resizes, clears and switches screens", async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 40, rows: 6, scrollback: 50 });
    const cached = new ScrollbackRows();
    const same = () => expect(cached.read(term)).toEqual(new ScrollbackRows().read(term));
    try {
      await write(term, lines(0, 20));
      same();
      await write(term, lines(20, 3));
      same();
      await write(term, lines(23, 80));
      same();
      await write(term, lines(103, 1));
      same();
      term.resize(30, 6);
      await write(term, lines(104, 2));
      same();
      term.resize(30, 9);
      same();
      await write(term, "\x1b[2J\x1b[3J\x1b[H" + lines(200, 4));
      same();
      await write(term, "\x1b[?1049h" + lines(300, 3));
      same();
      await write(term, "\x1b[?1049l" + lines(400, 2));
      same();
    } finally {
      term.dispose();
    }
  });
});
