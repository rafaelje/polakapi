// Agent CLIs draw an input box at the bottom of the screen: what the user is
// still typing, a placeholder ("Ask Codex to do anything", `Try "…"`) or a
// suggested next prompt, followed by status lines. None of it has been sent,
// so it must not be read as the user's request. This cuts the screen just
// above that box, leaving only the conversation.

const RULE = /^\s*[─━]{12,}\s*$/;
const CODEX_COMPOSER = /^\s*›\s/;
const CODEX_STATUS = /for shortcuts|context left|Context \d+% used|esc to interrupt|⏎ send/i;
/** The input box and its status lines are never taller than this. */
const BOX_LINES = 14;

export function conversationText(screen: string): string {
  const lines = screen.split("\n");
  const cut = boxStart(lines);
  return (cut === null ? lines : lines.slice(0, cut)).join("\n").trimEnd();
}

function boxStart(lines: readonly string[]): number | null {
  const floor = Math.max(0, lines.length - BOX_LINES - 6);

  // Claude Code: the prompt sits between two horizontal rules.
  const rules: number[] = [];
  for (let i = lines.length - 1; i >= floor && rules.length < 2; i -= 1) {
    if (RULE.test(lines[i])) rules.push(i);
  }
  if (rules.length === 2 && rules[0] - rules[1] <= BOX_LINES) return rules[1];

  // Gemini CLI: a rounded box (╭ … ╰) holds the prompt.
  for (let i = lines.length - 1; i >= floor; i -= 1) {
    if (/^\s*╰/.test(lines[i])) {
      for (let j = i; j >= floor; j -= 1) if (/^\s*╭/.test(lines[j])) return j;
      break;
    }
  }

  // Codex: a `›` composer line followed by its status lines.
  for (let i = lines.length - 1; i >= floor; i -= 1) {
    if (!CODEX_COMPOSER.test(lines[i])) continue;
    if (lines.slice(i + 1).some((line) => CODEX_STATUS.test(line))) return i;
    break;
  }
  return null;
}
