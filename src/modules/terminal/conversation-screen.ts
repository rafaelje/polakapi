import type { Terminal } from "@xterm/xterm";

export type ConversationAgent = "codex" | "claude";
export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
}
export interface ConversationScreen {
  turns: ConversationTurn[];
  working?: boolean;
  input: "ready" | "terminal-draft" | "unavailable";
}

interface Row {
  text: string;
  wrapped?: boolean;
  hint?: boolean;
}

const RULE = /^\s*[─━]{3,}\s*$/;
const DECORATION =
  /^\s*(?:[─━]{3,}|[✻✽✶✢✳✴·✦].*\b(?:for \d|…)|Worked for <?\d|[└⎿]|Ran \d+ (?:shell )?commands?\b)/;
const WORKING = /^\s*(?:• Working \(.*esc to interrupt|[✻✽✶✢✳✴·✦]\s*[^ ]+…)/i;
const TOOL =
  /^(?:Explored$|Ran (?:a |\d+ )?(?:shell )?commands?\b|Searched for |Bash\(|Read\(|Write\(|Edit\(|Grep\(|Glob\()/;
const MENU = /^(?:\d+[.)]\s|Yes, |No, |Allow once|Always allow)/i;
const CODEX_STATUS = /for shortcuts|context (?:left|\d+% used)|esc to interrupt|⏎ send/i;

function composer(
  agent: ConversationAgent,
  rows: readonly Row[],
  cursorRow: number,
): { start: number; prompt: number } | null {
  const marker = agent === "codex" ? /^\s*›(?:\s|$)/ : /^\s*[❯>](?:\s|$)/;
  const floor = Math.max(0, rows.length - 36);
  for (let i = rows.length - 1; i >= floor; i--) {
    if (!marker.test(rows[i].text)) continue;
    if (MENU.test(rows[i].text.trim().slice(1).trimStart())) return null;
    if (agent === "claude") {
      if (
        i > 0 &&
        RULE.test(rows[i - 1].text) &&
        rows.slice(i + 1).some((row) => RULE.test(row.text))
      )
        return { start: i - 1, prompt: i };
    } else if (
      (i === cursorRow || rows.slice(i + 1).some((row) => CODEX_STATUS.test(row.text))) &&
      !rows.slice(i + 1).some((row) => /^\s*[•●]/.test(row.text))
    ) {
      return { start: i, prompt: i };
    }
    break;
  }
  return null;
}

export class ConversationViewport {
  private earlier: Row[] = [];
  private previous: Row[] = [];

  update(rows: Row[]): Row[] {
    let first = 0;
    let end = rows.length;
    while (first < end && !rows[first].text.trim()) first++;
    while (end > first && !rows[end - 1].text.trim()) end--;
    const next = rows.slice(first, end);
    if (!next.length || /(?:>_ OpenAI Codex|▛.*Claude Code)/.test(next[0].text)) {
      this.earlier = [];
    } else {
      let best = -1;
      let longest = 0;
      for (let i = 0; i < this.previous.length; i++) {
        let matches = 0;
        while (matches < next.length && this.previous[i + matches]?.text === next[matches].text)
          matches++;
        if (matches > longest) {
          best = i;
          longest = matches;
        }
      }
      if (best < 0) {
        best = this.previous.length;
        const tail = this.previous[best - 1]?.text;
        if (tail && next[0].text.startsWith(tail)) best--;
      }
      if (best > 0) this.earlier = this.earlier.concat(this.previous.slice(0, best)).slice(-5000);
    }
    this.previous = next;
    return this.earlier.concat(next);
  }
}

export function projectConversation(
  agent: ConversationAgent,
  rows: readonly Row[],
  cursorRow: number,
  cursorX: number,
  viewport?: ConversationViewport,
): ConversationScreen {
  const box = composer(agent, rows, cursorRow);
  if (!box) return { turns: [], input: "unavailable" };
  const turns: ConversationTurn[] = [];
  let current: ConversationTurn | undefined;
  let paragraphBreak = false;
  let skipTool = false;
  const marker = agent === "codex" ? /^\s*›(?: |$)(.*)/ : /^\s*❯(?: |$)(.*)/;
  const bullet = agent === "codex" ? /^\s*•(?: |$)(.*)/ : /^\s*[⏺●](?: |$)(.*)/;
  const start = (role: ConversationTurn["role"], text: string): void => {
    current = { role, text };
    turns.push(current);
    paragraphBreak = false;
  };

  const history = rows.slice(0, box.start);
  const working = history.slice(-5).some((row) => WORKING.test(row.text));
  const spoken = history.filter((row) => !WORKING.test(row.text));
  for (const row of viewport ? viewport.update(spoken) : spoken) {
    const line = row.text;
    if (row.wrapped && current && !skipTool) {
      current.text += line;
      continue;
    }
    const user = marker.exec(line);
    const assistant = bullet.exec(line);
    if (user) {
      skipTool = false;
      start("user", user[1]);
    } else if (assistant) {
      skipTool = TOOL.test(assistant[1]);
      if (!skipTool) start("assistant", assistant[1]);
    } else if (!line.trim()) {
      paragraphBreak = true;
    } else if (!DECORATION.test(line) && (current || skipTool)) {
      if (skipTool && agent === "claude") continue;
      const followsTool = skipTool;
      skipTool = false;
      const content = line.replace(/^ {1,2}/, "");
      if (!current || followsTool) start("assistant", content);
      else current.text += (paragraphBreak ? "\n\n" : "\n") + content;
      paragraphBreak = false;
    }
  }

  const prompt = rows[box.prompt];
  const markerEnd = prompt.text.search(/[›❯>]/) + 2;
  const text = prompt.text.slice(markerEnd).trim();
  const placeholder = prompt.hint || /^(?:Ask Codex to do anything|Try ".*")$/.test(text);
  const continuation =
    rows[box.prompt + 1]?.wrapped ||
    (cursorRow > box.prompt &&
      (agent === "claude" ||
        rows.slice(box.prompt + 1, cursorRow + 1).some((row) => row.text.trim())));
  const input =
    (!text || placeholder) && !continuation && !(cursorRow === box.prompt && cursorX > markerEnd)
      ? "ready"
      : "terminal-draft";
  return {
    turns: turns.filter((turn) => turn.text.trim().length > 0),
    input,
    ...(working ? { working } : {}),
  };
}

export function readConversation(
  term: Terminal,
  agent: ConversationAgent,
  viewport?: ConversationViewport,
): ConversationScreen {
  const buffer = term.buffer.active;
  if (!term.modes.bracketedPasteMode) return { turns: [], input: "unavailable" };
  const rows: Row[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    const marker = /^\s*[›❯>]\s+/.exec(text);
    const cell = marker && line.getCell(marker[0].length);
    rows.push({ text, wrapped: line.isWrapped, hint: !!cell && !!cell.isDim() });
  }
  while (rows.length && !rows[rows.length - 1].text.trim()) rows.pop();
  return projectConversation(
    agent,
    rows,
    buffer.baseY + buffer.cursorY,
    buffer.cursorX,
    buffer.type === "alternate" ? viewport : undefined,
  );
}

export function conversationInput(text: string): string {
  const printable = Array.from(text.replace(/\r\n?/g, "\n"))
    .filter((c) => {
      const n = c.charCodeAt(0);
      return c === "\n" || c === "\t" || (n >= 32 && (n < 127 || n > 159));
    })
    .join("");
  if (!printable.trim()) throw new Error("Enter a message to send.");
  return "\x1b[200~" + printable + "\x1b[201~\r";
}
