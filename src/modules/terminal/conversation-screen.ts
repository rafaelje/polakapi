import { codexPermission, type PermissionPrompt } from "./conversation-permission";
import type { Terminal } from "@xterm/xterm";

import { bannerSettings, footerSettings, type ConversationSettings } from "./conversation-settings";

export type ConversationAgent = "codex" | "claude";
export interface ConversationTurn {
  role: "user" | "assistant" | "tool" | "reasoning" | "activity" | "tool-result";
  text: string;
  detail?: string;
  output?: string;
  callId?: string;
  failed?: boolean;
  commentary?: boolean;
}
export interface ConversationScreen {
  turns: ConversationTurn[];
  working?: boolean;
  permission?: PermissionPrompt;
  nativeScreen?: string;
  banner?: ConversationSettings;
  footer?: ConversationSettings;
  input: "ready" | "terminal-draft" | "unavailable";
}

interface Row {
  text: string;
  wrapped?: boolean;
  hint?: boolean;
}

const RULE = /^\s*[─━]{3,}\s*$/;
const DECORATION = /^\s*(?:[─━]{3,}|[✻✽✶✢✳✴·✦].*\bfor \d|Worked for <?\d)/;
const SPINNER = /^\s*[✻✽✶✢✳✴·✦]\s*[^ ]+…/;
const PROGRESS = /^\s*• (.+?) \(.*esc to interrupt.*\)\s*$/i;
const CODEX_TOOL =
  /^(?:Explored$|(?:Ran|Running|Called|Calling|Edited|Editing|Added|Deleted|Searching|Searched|Updated plan)\b)/;
const CLAUDE_TOOL = /^[\w.:-]+\(/;
const GROUP =
  /^(?:Thought for <?\d+(?:ms|s|m|h)|(?:Ran|Read|Searched|Edited|Wrote|Listed|Called) \d+ (?:shell commands?|files?|patterns?|director(?:y|ies)|tools?))\b/i;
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

  private progress = new Map<string, { text: string; after: number }[]>();

  addProgress(turns: ConversationTurn[], label: string | undefined): ConversationTurn[] {
    let key = "";
    let start = -1;
    const result: ConversationTurn[] = [];
    const counts = new Map<string, number>();
    const close = (end: number): void => {
      const seen = this.progress.get(key);
      if (!seen || start === -1) return;
      for (const entry of seen.slice().reverse()) {
        const at = Math.min(start + 1 + entry.after, end);
        result.splice(at, 0, { role: "reasoning", text: entry.text });
      }
    };
    if (!turns.length) this.progress.clear();
    for (const turn of turns) {
      if (turn.role === "user") {
        close(result.length);
        start = result.length;
        const count = (counts.get(turn.text) ?? 0) + 1;
        counts.set(turn.text, count);
        key = count + "\n" + turn.text;
      }
      result.push(turn);
    }
    if (label && key) {
      const seen = this.progress.get(key) ?? [];
      if (!seen.some((entry) => entry.text === label)) {
        seen.push({ text: label, after: result.length - start - 1 });
        this.progress.set(key, seen);
        if (this.progress.size > 128)
          this.progress.delete(this.progress.keys().next().value as string);
      }
    }
    close(result.length);
    return result;
  }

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
  alternate = true,
): ConversationScreen {
  const box = composer(agent, rows, cursorRow);
  if (!box) return { turns: [], input: "unavailable" };
  const turns: ConversationTurn[] = [];
  let current: ConversationTurn | undefined;
  let paragraphBreak = false;
  let progress: string | undefined;
  let working = false;
  const marker = agent === "codex" ? /^\s*›(?: |$)(.*)/ : /^\s*❯(?: |$)(.*)/;
  const bullet = agent === "codex" ? /^\s*•(?: |$)(.*)/ : /^\s*[⏺●](?: |$)(.*)/;
  const start = (role: ConversationTurn["role"], text: string): void => {
    current = { role, text };
    turns.push(current);
    paragraphBreak = false;
  };

  const history = rows.slice(0, box.start);
  if (
    agent === "claude" &&
    /^\s*[○◐◑◒◓◔◕●]\s+\w+\s+·\s+\/effort\s*$/i.test(history[history.length - 1]?.text ?? "")
  )
    history.pop();
  const spoken = history.filter(({ text }) => {
    const match = agent === "codex" && PROGRESS.exec(text);
    if (!match && !SPINNER.test(text)) return true;
    working = true;
    if (match && !/^(?:Working|Thinking|Processing)$/i.test(match[1])) progress = match[1];
    return false;
  });
  for (const row of viewport && alternate ? viewport.update(spoken) : spoken) {
    const line = row.text;
    if (row.wrapped && current) {
      if (current.role === "tool" && current.detail !== undefined) current.detail += line;
      else current.text += line;
      continue;
    }
    const user = marker.exec(line);
    const assistant = bullet.exec(line);
    if (user) {
      start("user", user[1]);
    } else if (assistant) {
      const text = assistant[1];
      const tool = agent === "codex" ? CODEX_TOOL.test(text) : CLAUDE_TOOL.test(text);
      start(tool ? "tool" : "assistant", text);
    } else if (!line.trim()) {
      paragraphBreak = true;
    } else if (agent === "claude" && GROUP.test(line.trim())) {
      start("activity", line.trim());
    } else if (!DECORATION.test(line) && current) {
      if (
        (current.role === "tool" || current.role === "activity") &&
        (agent === "claude" || /^\s*(?:[└├│⎿]| {4})/.test(line))
      ) {
        const detail = line.replace(/^\s*[└├│⎿]\s*/, "").trimEnd();
        current.detail = current.detail === undefined ? detail : current.detail + "\n" + detail;
      } else {
        const content = line.replace(/^ {1,2}/, "");
        if (current.role === "tool" || current.role === "activity") start("assistant", content);
        else current.text += (paragraphBreak ? "\n\n" : "\n") + content;
      }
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
  const header = history.slice(0, 10).map((row) => row.text);
  const firstMessage = header.findIndex((line) => marker.test(line) || bullet.test(line));
  const banner = bannerSettings(agent, firstMessage < 0 ? header : header.slice(0, firstMessage));
  const below = agent === "codex" && input === "terminal-draft" ? [] : rows.slice(box.prompt + 1);
  const rule = agent === "claude" ? below.findIndex((row) => RULE.test(row.text)) : -1;
  if (below.slice(rule + 1).some((row) => /\besc to interrupt\b/i.test(row.text))) working = true;
  const footer = footerSettings(
    agent,
    below
      .slice(rule + 1)
      .filter((row) => !row.wrapped)
      .map((row) => row.text),
  );
  const messages = turns.filter((turn) => turn.text.trim().length > 0);
  return {
    turns: viewport
      ? viewport.addProgress(messages, progress)
      : progress
        ? [...messages, { role: "reasoning", text: progress }]
        : messages,
    input,
    ...(working ? { working } : {}),
    ...(Object.keys(banner).length && { banner }),
    ...(Object.keys(footer).length && { footer }),
  };
}

export function readConversation(
  term: Terminal,
  agent: ConversationAgent,
  viewport?: ConversationViewport,
): ConversationScreen {
  const buffer = term.buffer.active;
  const visible: string[] = [];
  for (let i = buffer.baseY; i < buffer.length; i++)
    visible.push(buffer.getLine(i)?.translateToString(true) ?? "");
  const permission = agent === "codex" ? codexPermission(visible) : undefined;
  if (permission) return { turns: [], input: "unavailable", permission };
  const nativeScreen = visible.join("\n").trimEnd();
  if (!term.modes.bracketedPasteMode) return { turns: [], input: "unavailable", nativeScreen };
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
  const projection = projectConversation(
    agent,
    rows,
    buffer.baseY + buffer.cursorY,
    buffer.cursorX,
    viewport,
    buffer.type === "alternate",
  );
  if (projection.input === "unavailable") projection.nativeScreen = nativeScreen;
  return projection;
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
