import type { ConversationScreen, ConversationTurn } from "./conversation-screen";

interface Row {
  text: string;
  wrapped?: boolean;
  hint?: boolean;
}

const RULE = /^\s*[─━]{3,}\s*$/;
const PROMPT = /^\s*>\s?(.*)$/;
const SPINNER = /^\s*[⠋-⣿]\s+/;

export function projectAntigravity(
  rows: readonly Row[],
  cursorRow: number,
  cursorX: number,
): ConversationScreen {
  let prompt = -1;
  let bottom = -1;
  for (let i = rows.length - 1; i > 0; i--) {
    if (!PROMPT.test(rows[i].text) || !RULE.test(rows[i - 1].text)) continue;
    bottom = rows.findIndex((row, index) => index > i && RULE.test(row.text));
    if (bottom < 0 || cursorRow < i || cursorRow >= bottom) continue;
    prompt = i;
    break;
  }
  if (prompt < 0) return { turns: [], input: "unavailable" };

  const turns: ConversationTurn[] = [];
  let current: ConversationTurn | undefined;
  let blank = false;
  let working = false;
  for (const row of rows.slice(0, prompt - 1)) {
    const text = row.text;
    if (row.wrapped && current) {
      current.text += text.trimEnd();
      continue;
    }
    if (RULE.test(text)) continue;
    if (SPINNER.test(text)) {
      working = true;
      blank = true;
      continue;
    }
    if (/^\s*└ Tip:/.test(text)) continue;
    const user = PROMPT.exec(text);
    const thought = /^\s*▸\s+(Thought for .*)/.exec(text);
    const tool = /^\s*[●⏺]\s+(.+)/.exec(text);
    if (user || thought || tool) {
      current = {
        role: user ? "user" : thought ? "reasoning" : "tool",
        text: (user ?? thought ?? tool)![1].trimEnd(),
      };
      turns.push(current);
      blank = false;
    } else if (!text.trim()) {
      blank = true;
    } else if (current) {
      const content = text.replace(/^ {1,2}/, "").trimEnd();
      if (blank && current.role !== "assistant") {
        current = { role: "assistant", text: content };
        turns.push(current);
      } else current.text += (blank ? "\n\n" : "\n") + content;
      blank = false;
    }
  }
  const markerEnd = rows[prompt].text.indexOf(">") + 2;
  const draft = PROMPT.exec(rows[prompt].text)![1].trim();
  const placeholder = rows[prompt].hint === true;
  const continuation = rows.slice(prompt + 1, bottom).some((row) => row.text.trim());
  const footer = rows
    .slice(bottom + 1)
    .map((row) => row.text)
    .join("\n");
  if (/↑\/↓|enter.*Select|esc to dismiss/i.test(footer)) return { turns: [], input: "unavailable" };
  working ||= /esc to cancel/i.test(footer);
  return {
    turns: turns.filter((turn) => turn.text.trim()),
    input:
      (!draft || placeholder) && !continuation && !(cursorRow === prompt && cursorX > markerEnd)
        ? "ready"
        : "terminal-draft",
    ...(working && { working: true }),
  };
}
