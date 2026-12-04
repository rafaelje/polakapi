import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { applySetting, claudeModelReply } from "./conversation-driver";
import { accessChoice, type ModelChoice } from "./conversation-settings";
import type { ConversationAgent } from "./conversation-screen";

const terms: Terminal[] = [];
afterEach(() => terms.splice(0).forEach((term) => term.dispose()));

function harness(agent: ConversationAgent, react: (data: string) => string[] | undefined) {
  const term = new Terminal({ allowProposedApi: true, cols: 120, rows: 24 });
  terms.push(term);
  const sent: string[] = [];
  const draw = (lines: string[]) =>
    new Promise<void>((done) => term.write("\x1b[?2004h\x1b[2J\x1b[H" + lines.join("\r\n"), done));
  const host = {
    term,
    agent,
    write: (data: string) => {
      sent.push(data);
      const next = react(data);
      if (next) setTimeout(() => void draw(next), 20);
      return Promise.resolve();
    },
  };
  return { host, sent, draw };
}

const claudePrompt = (mode: string) => [
  "❯ First?",
  "⏺ Yes.",
  "────────────",
  "❯ ",
  "────────────",
  `  ${mode} on (shift+tab to cycle)`,
];

describe("applySetting", () => {
  it("cycles Claude permission modes with Shift+Tab until the chosen one shows", async () => {
    const modes = ["⏵⏵ auto mode", "⏸ manual mode", "⏵⏵ accept edits", "⏸ plan mode"];
    let at = 0;
    const { host, sent, draw } = harness("claude", (data) =>
      data === "\x1b[Z" ? claudePrompt(modes[++at % modes.length]) : undefined,
    );
    await draw(claudePrompt(modes[0]));
    await applySetting(host, { kind: "access", access: accessChoice("claude", "plan")! });
    expect(sent).toEqual(["\x1b[Z", "\x1b[Z", "\x1b[Z"]);
  });

  it("moves Claude's effort slider and keeps the change to this session", async () => {
    const levels = ["low", "medium", "high", "xhigh", "max"];
    const labels = "     low     medium     high     xhigh      max";
    const picker = (level: string) => {
      const index = labels.indexOf(level) + Math.floor(level.length / 2);
      return [
        "  Effort",
        "     Faster                             Smarter",
        "     " + "─".repeat(index - 5) + "▲" + "─".repeat(40 - index) + "      Ultracode  off",
        labels,
        "  ←/→ to adjust · s to use this session only · Enter to save · Esc to cancel",
      ];
    };
    let level = 2;
    const { host, sent, draw } = harness("claude", (data) => {
      if (data === "/effort") return ["❯ /effort"];
      if (data === "\r") return picker(levels[level]);
      if (data.startsWith("\x1b[D")) return picker(levels[(level -= data.length / 3)]);
      if (data === "s") return ["⎿ Set effort level to " + levels[level] + " (this session only)"];
    });
    await draw(claudePrompt("⏵⏵ auto mode"));
    await applySetting(host, {
      kind: "effort",
      model: { id: "opus", label: "Opus 5.5", efforts: levels },
      effort: "low",
    });
    expect(sent).toEqual(["/effort", "\r", "\x1b[D\x1b[D", "s"]);
  });

  it("picks a Codex model and effort through /model and saves them for the session only", async () => {
    const models = ["GPT-6.2-Sol", "GPT-6.2-Astra", "GPT-6.1-Sol"];
    const efforts = ["Low", "Medium", "High", "Extra high"];
    let row = 1;
    let screen: "prompt" | "models" | "efforts" = "prompt";
    const list = (title: string, items: string[]) => [
      "  " + title,
      ...items.map(
        (item, index) => `${index === row ? "›" : " "} ${index + 1}. ${item}       Description`,
      ),
      "  enter select · esc back",
    ];
    const { host, sent, draw } = harness("codex", (data) => {
      if (data === "/model") return ["› /model"];
      if (data === "\r" && screen === "prompt") {
        screen = "models";
        return list("Select Model and Effort", models);
      }
      if (data.startsWith("\x1b[B") || data.startsWith("\x1b[A")) {
        row += (data.startsWith("\x1b[B") ? 1 : -1) * (data.length / 3);
        return list(
          screen === "models"
            ? "Select Model and Effort"
            : "Select Reasoning Level for GPT-6.2-Sol",
          screen === "models" ? models : efforts,
        );
      }
      if (data === "\x1b[C") {
        screen = "efforts";
        row = 1;
        return list("Select Reasoning Level for GPT-6.2-Sol", efforts);
      }
      if (data === "s")
        return ["• Model changed to gpt-6.2-sol xhigh", "› Ask Codex to do anything"];
    });
    await draw(["› Ask Codex to do anything", "  GPT-6.2-Astra high · ~/project"]);
    const model: ModelChoice = {
      id: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      efforts: ["low", "medium", "high", "xhigh"],
    };
    await applySetting(host, { kind: "model", model, effort: "xhigh" });
    expect(sent).toEqual(["/model", "\r", "\x1b[A", "\x1b[C", "\x1b[B\x1b[B", "s"]);
  });

  it("goes through All models when Codex opens its quick model picker first", async () => {
    let screen: "prompt" | "quick" | "models" | "efforts" = "prompt";
    let row = 0;
    const quick = ["GPT-6.2-Astra · High", "All models"];
    const models = ["GPT-6.2-Sol", "GPT-6.2-Astra"];
    const list = (title: string, items: string[]) => [
      "  " + title,
      ...items.map((item, i) => `${i === row ? "›" : " "} ${i + 1}. ${item}       Description`),
      "  enter select · esc back",
    ];
    const { host, sent, draw } = harness("codex", (data) => {
      if (data === "/model") return ["› /model"];
      if (data === "\r" && screen === "prompt") {
        screen = "quick";
        return list("Select Model", quick);
      }
      if (data === "\r" && screen === "quick") {
        screen = "models";
        row = 1;
        return list("Select Model and Effort", models);
      }
      if (data.startsWith("\x1b[B") || data.startsWith("\x1b[A")) {
        row += (data.startsWith("\x1b[B") ? 1 : -1) * (data.length / 3);
        return screen === "quick"
          ? list("Select Model", quick)
          : list("Select Model and Effort", models);
      }
      if (data === "\x1b[C") {
        screen = "efforts";
        row = 0;
        return list("Select Reasoning Level for GPT-6.2-Sol", ["Low", "Medium"]);
      }
      if (data === "s") return ["• Model changed to gpt-6.2-sol low", "› Ask Codex to do anything"];
    });
    await draw(["› Ask Codex to do anything"]);
    await applySetting(host, {
      kind: "model",
      model: { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium"] },
      effort: "low",
    });
    expect(sent).toEqual(["/model", "\r", "\x1b[B", "\r", "\x1b[A", "\x1b[C", "s"]);
  });

  it("only counts Claude's reply to the /model command just sent", () => {
    const before = [
      "❯ /model sonnet",
      "  ⎿  Set model to Sonnet 5.5",
      "────────────",
      "❯ /model opus",
      "────────────",
    ];
    expect(claudeModelReply(before, "/model opus")).toBeUndefined();
    const refused = [
      ...before.slice(0, 2),
      "❯ /model opus",
      "  ⎿  Unknown model: opus",
      "────────────",
      "❯ ",
    ];
    expect(claudeModelReply(refused, "/model opus")).toBe("refused");
    expect(
      claudeModelReply(
        [...before.slice(0, 2), "❯ /model opus", "  ⎿  Set model to Opus"],
        "/model opus",
      ),
    ).toBe("set");
  });

  it("stops changing Claude's mode when a prompt replaces the composer", async () => {
    const question = [
      "─".repeat(40),
      " Bash command",
      "   npm test",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No, and tell Claude what to do differently (esc)",
      " Esc to cancel · Tab to amend",
    ];
    const { host, sent, draw } = harness("claude", () => undefined);
    await draw(question);
    await expect(
      applySetting(host, { kind: "access", access: accessChoice("claude", "plan")! }),
    ).rejects.toThrow("waiting for an answer");
    expect(sent).toEqual([]);

    const later = harness("claude", (data) => (data === "\x1b[Z" ? question : undefined));
    await later.draw(claudePrompt("⏵⏵ auto mode"));
    await expect(
      applySetting(later.host, { kind: "access", access: accessChoice("claude", "plan")! }),
    ).rejects.toThrow("waiting for an answer");
    expect(later.sent).toEqual(["\x1b[Z"]);
  });

  it("backs out of a Codex picker when the option is missing", async () => {
    const { host, sent, draw } = harness("codex", (data) => {
      if (data === "/permissions") return ["› /permissions"];
      if (data === "\r")
        return ["  Update Model Permissions", "› 1. Ask for approval   Description"];
      if (data === "\x1b") return ["› Ask Codex to do anything"];
    });
    await draw(["› Ask Codex to do anything"]);
    await expect(
      applySetting(host, { kind: "access", access: accessChoice("codex", "read-only")! }),
    ).rejects.toThrow();
    expect(sent[sent.length - 1]).toBe("\x1b");
  });
});
