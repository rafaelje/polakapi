import { claudePrompt, codexPermission, type PermissionPrompt } from "./conversation-permission";
import type { IBuffer, IBufferLine, IMarker, Terminal } from "@xterm/xterm";

import { bannerSettings, footerSettings, type ConversationSettings } from "./conversation-settings";
import { projectAntigravity } from "./conversation-antigravity";

export type ConversationAgent = "codex" | "claude" | "agy";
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
  contextPercent?: number;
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
const CODEX_STATUS =
  /for shortcuts|context (?:left|used|\d+% (?:used|left))|esc to interrupt|⏎ send/i;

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
    } else if (this.previous.length) {
      const before = identities(this.previous);
      const after = identities(next);
      const shift = before.join("\n") === after.join("\n") ? 0 : scrolledBy(before, after);
      if (shift) this.earlier = this.earlier.concat(this.previous.slice(0, shift)).slice(-5000);
    }
    this.previous = next;
    return this.earlier.concat(next);
  }
}

const SCROLLBAR = /[│┃█]$/;

function identities(rows: readonly Row[]): string[] {
  const texts = rows.map((row) => row.text.trimEnd());
  const bar = texts.filter((text) => SCROLLBAR.test(text)).length >= 3;
  return bar ? texts.map((text) => text.replace(SCROLLBAR, "").trimEnd()) : texts;
}

function scrolledBy(previous: readonly string[], next: readonly string[]): number {
  const count = (texts: readonly string[]) => {
    const seen = new Map<string, number>();
    for (const text of texts) seen.set(text, (seen.get(text) ?? 0) + 1);
    return seen;
  };
  const once = { previous: count(previous), next: count(next) };
  let found = 0;
  for (let shift = 1; shift < previous.length; shift++) {
    let comparable = 0;
    let matches = 0;
    let anchored = false;
    for (let i = 0; i + shift < previous.length && i < next.length; i++) {
      const old = previous[i + shift];
      const now = next[i];
      if (!old || !now) continue;
      comparable++;
      if (old !== now) continue;
      matches++;
      if (once.previous.get(old) === 1 && once.next.get(now) === 1) anchored = true;
    }
    if (!anchored || matches * 100 < comparable * 30) continue;
    if (found) return 0;
    found = shift;
  }
  return found;
}

export function projectConversation(
  agent: ConversationAgent,
  rows: readonly Row[],
  cursorRow: number,
  cursorX: number,
  viewport?: ConversationViewport,
  alternate = true,
): ConversationScreen {
  if (agent === "agy") return projectAntigravity(rows, cursorRow, cursorX);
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
  const placeholder = prompt.hint ?? /^(?:Ask Codex to do anything|Try ".*")$/.test(text);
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
  const footerLines = below
    .slice(rule + 1)
    .filter((row) => !row.wrapped)
    .map((row) => row.text);
  const footer = footerSettings(agent, footerLines);
  const contextPercent =
    agent === "codex"
      ? codexContextPercent(rows, box.prompt, input === "terminal-draft" ? cursorRow : undefined)
      : undefined;
  for (const turn of turns) turn.text = turn.text.replace(/[^\S\n]+$/gm, "");
  const messages = turns.filter((turn) => turn.text.trim().length > 0);
  return {
    turns: viewport
      ? viewport.addProgress(messages, progress)
      : progress
        ? [...messages, { role: "reasoning", text: progress }]
        : messages,
    input,
    ...(contextPercent !== undefined && { contextPercent }),
    ...(working ? { working } : {}),
    ...(Object.keys(banner).length && { banner }),
    ...(Object.keys(footer).length && { footer }),
  };
}

function codexContextPercent(
  rows: readonly Row[],
  prompt: number,
  draftCursor?: number,
): number | undefined {
  const floor = Math.max(prompt, draftCursor ?? prompt);
  for (let i = rows.length - 1; i > floor; i--) {
    const row = rows[i];
    if (!row.text.trim()) continue;
    if (!row.wrapped) {
      const fields =
        draftCursor === undefined ? [row.text] : row.text.trim().split(/\s*[·│|•]\s*|\s{2,}/);
      for (const field of fields) {
        const match =
          /\b(\d{1,3})%\s+context\s+(left|used)\b|\bcontext\s+(\d{1,3})%\s+(left|used)\b/i.exec(
            field,
          );
        if (!match || (draftCursor !== undefined && match[0] !== field)) continue;
        const value = Number(match[1] ?? match[3]);
        if (value <= 100)
          return (match[2] ?? match[4]).toLowerCase() === "left" ? 100 - value : value;
      }
    }
    if (draftCursor !== undefined) break; // Earlier rows can be multiline draft text.
  }
  return undefined;
}

function styledHint(line: IBufferLine, start: number): boolean {
  for (let x = start; x < Math.min(line.length, start + 4); x++) {
    const cell = line.getCell(x);
    if (!cell || cell.isInverse() || !cell.getChars().trim()) continue;
    return !!cell.isDim() || !cell.isFgDefault();
  }
  return false;
}

function readRow(buffer: IBuffer, index: number): Row | undefined {
  const line = buffer.getLine(index);
  if (!line) return undefined;
  const text = line.translateToString(true);
  const marker = /^\s*[›❯>]\s+/.exec(text);
  return { text, wrapped: line.isWrapped, hint: !!marker && styledHint(line, marker[0].length) };
}

export class ScrollbackRows {
  private rows: Row[] = [];
  private marker?: IMarker;
  private cols = 0;

  read(term: Terminal): Row[] {
    const buffer = term.buffer.active;
    if (buffer.type !== "normal" || term.cols !== this.cols) this.reset(term.cols);
    if (this.rows.length) {
      const line = this.marker && !this.marker.isDisposed ? this.marker.line : -1;
      const dropped = this.rows.length - 1 - line;
      if (line < 0 || dropped < 0) this.reset(term.cols);
      else if (dropped > 0) this.rows.splice(0, dropped);
    }
    if (this.rows.length > buffer.baseY) this.rows.length = buffer.baseY;
    const last = this.rows.length - 1;
    if (last >= 0 && buffer.getLine(last)?.translateToString(true) !== this.rows[last].text)
      this.reset(term.cols);
    const known = this.rows.length;
    for (let i = known; i < buffer.baseY; i++) {
      const row = readRow(buffer, i);
      if (row) this.rows.push(row);
    }
    if (buffer.type === "normal" && this.rows.length && this.rows.length !== known) {
      this.marker?.dispose();
      this.marker = term.registerMarker(this.rows.length - 1 - buffer.baseY - buffer.cursorY);
    }
    const rows = buffer.type === "normal" ? this.rows.slice() : [];
    for (let i = buffer.type === "normal" ? buffer.baseY : 0; i < buffer.length; i++) {
      const row = readRow(buffer, i);
      if (row) rows.push(row);
    }
    return rows;
  }

  private reset(cols: number): void {
    this.rows = [];
    this.marker?.dispose();
    this.marker = undefined;
    this.cols = cols;
  }
}

const scrollbacks = new WeakMap<Terminal, ScrollbackRows>();

export function readConversation(
  term: Terminal,
  agent: ConversationAgent,
  viewport?: ConversationViewport,
): ConversationScreen {
  const buffer = term.buffer.active;
  const visible: string[] = [];
  for (let i = buffer.baseY; i < buffer.length; i++)
    visible.push(buffer.getLine(i)?.translateToString(true) ?? "");
  const permission =
    agent === "codex"
      ? codexPermission(visible)
      : agent === "claude"
        ? claudePrompt(visible)
        : undefined;
  if (permission) return { turns: [], input: "unavailable", permission };
  const nativeScreen = visible.join("\n").trimEnd();
  if (!term.modes.bracketedPasteMode) return { turns: [], input: "unavailable", nativeScreen };
  let scrollback = scrollbacks.get(term);
  if (!scrollback) scrollbacks.set(term, (scrollback = new ScrollbackRows()));
  const rows = scrollback.read(term);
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
