import { describe, expect, it } from "vitest";
import { conversationText } from "./terminal-screen";
import { quickSummary } from "./quick-summary";

const RULE = "─".repeat(80);

// Screens as polakapi read them from real sessions (blank runs shortened).
const CLAUDE_WITH_SUGGESTION = [
  "▐▛███▛█   Claude Code v2.1.332",
  "▝▜██████▀  Opus 4.7 with high effort · Claude Max",
  " ▝▝   ▝▝   ~/Herd/simple-c",
  "",
  "❯ dime cuantas lineas de php tiene este proyecto                                  ",
  "",
  "  Ran 1 shell command ",
  "",
  "⏺ 426,694 líneas de PHP (excluyendo vendor/, node_modules/ y storage/).",
  "",
  "✻ Sautéed for 5s · done 1:57 AM",
  "",
  "",
  RULE,
  "❯ ¿y cuántas de typescript?",
  RULE,
  "  ⚠ Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker",
  "  RAFA  01:57 AM │ ✨ +59°F │ ~/Herd/simple-c │ chart/bulk-update",
  "  HARN: CC 2.1.332 │ MODEL: Opus 4.7/high │ NODE: v26.7.0",
  "  CONTEXT: ●●●○○○●○○○○○ 7%",
  "  CLAUDE.md(0.2%) · MEMORY.md(0.1%) · SKILLS(8)",
  "  USE: $0.44 │ 0 tok │ 3m session · API 6s │ +0/-0 lines",
  "  ⏵⏵ accept edits on (shift+tab to cycle) · PR #1043",
].join("\n");

const CLAUDE_EMPTY = [
  "▐▛███▛█   Claude Code v2.1.332",
  " ▝▝   ▝▝   ~/Herd/simple-c",
  "",
  "",
  RULE,
  '❯ Try "fix typecheck errors"',
  RULE,
  "  ⏵⏵ accept edits on (shift+tab to cycle) · PR #1043",
].join("\n");

const CODEX_AFTER_ANSWER = [
  "› haz un resumen de seguridad",
  "• Explored",
  "  └ Read profileRoutes.php",
  "  La revisión fue estática. No ejecuté pruebas, no inspeccioné producción.",
  "",
  "  Worked for 1m 19s • 1:50 AM",
  " ",
  "› Ask Codex to do anything",
  " ",
  "  GPT-6.2-Sol high · ~/Herd/simple-c · chart/bulk-update · Context 9% used · 86.6K used",
  "  ← for agents · ? for shortcuts",
].join("\n");

describe("conversationText", () => {
  it("drops Claude Code's input box with its suggested prompt and status lines", () => {
    const text = conversationText(CLAUDE_WITH_SUGGESTION);
    expect(text).toContain("dime cuantas lineas de php");
    expect(text).not.toContain("typescript");
    expect(text).not.toContain("CONTEXT:");
    expect(text.endsWith("✻ Sautéed for 5s · done 1:57 AM")).toBe(true);
  });

  it("drops the Codex composer placeholder and status lines", () => {
    const text = conversationText(CODEX_AFTER_ANSWER);
    expect(text).not.toContain("Ask Codex");
    expect(text).not.toContain("for shortcuts");
    expect(text).toContain("› haz un resumen de seguridad");
  });

  it("drops a Gemini CLI input box", () => {
    const screen = [
      "> review the classification flow",
      "✦ 3 suggestions ready",
      "╭──────────────────────────────╮",
      "│ >   Type your message        │",
      "╰──────────────────────────────╯",
      "~/Herd/simple-c   gemini-2.5-pro",
    ].join("\n");
    expect(conversationText(screen)).toBe(
      "> review the classification flow\n✦ 3 suggestions ready",
    );
  });

  it("leaves a plain shell screen alone", () => {
    const screen = "$ pnpm dev\n  VITE ready in 412 ms\n$";
    expect(conversationText(screen)).toBe(screen);
  });
});

describe("quickSummary on real screens", () => {
  it("reads the request the user sent, never the suggestion or placeholder", () => {
    expect(quickSummary("claude", conversationText(CLAUDE_WITH_SUGGESTION))).toBe(
      "dime cuantas lineas de php tiene este proyecto",
    );
    expect(quickSummary("claude", conversationText(CLAUDE_EMPTY))).toBeNull();
    expect(quickSummary("codex", conversationText(CODEX_AFTER_ANSWER))).toBe(
      "haz un resumen de seguridad",
    );
  });
});
