import type { Terminal } from "@xterm/xterm";
import { readConversation, type ConversationAgent } from "./conversation-screen";
import type { AccessChoice, ModelChoice } from "./conversation-settings";

export type SettingChange =
  | { kind: "model"; model: ModelChoice; effort?: string }
  | { kind: "effort"; model: ModelChoice; effort: string }
  | { kind: "access"; access: AccessChoice };

export interface DriverHost {
  term: Terminal;
  agent: ConversationAgent;
  write(data: string): Promise<void>;
}

const KEY = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  backTab: "\x1b[Z",
  escape: "\x1b",
  enter: "\r",
};

const CODEX_MODELS = /^\s*Select Model and Effort\b/;
const CODEX_QUICK_MODELS = /^\s*Select Model\b(?! and Effort)/;
const CODEX_ANY_MODELS = /^\s*Select Model\b/;
const CODEX_EFFORT = /^\s*Select Reasoning Level\b/;
const CODEX_ACCESS = /^\s*Update Model Permissions\b/;
const CLAUDE_EFFORT = /to adjust.*session only/;
const CLAUDE_LEVELS = ["low", "medium", "high", "xhigh", "max"];

export class DriverError extends Error {}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function screen(term: Terminal): string[] {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let i = buffer.baseY; i < buffer.length; i++)
    lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
  return lines;
}

async function until<T>(read: () => T | undefined | null | false, timeout: number): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= end) throw new DriverError("The terminal did not respond in time.");
    await pause(40);
  }
}

interface PickerRow {
  index: number;
  label: string;
  selected: boolean;
}

function pickerRows(lines: string[]): PickerRow[] {
  const rows: PickerRow[] = [];
  for (const line of lines) {
    const match = /^(›|\s)\s?(\d+)\.\s+(.+?)(?:\s{2,}|$)/.exec(line);
    if (!match) continue;
    rows.push({
      index: Number(match[2]),
      label: match[3].replace(/\s*\((?:current|default)\)/gi, "").trim(),
      selected: match[1] === "›",
    });
  }
  return rows;
}

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/extra\s*high/, "xhigh")
    .replace(/[^a-z0-9]/g, "");

class Session {
  constructor(private readonly host: DriverHost) {}

  lines(): string[] {
    return screen(this.host.term);
  }

  shows(pattern: RegExp): boolean {
    return this.lines().some((line) => pattern.test(line));
  }

  send(data: string): Promise<void> {
    return this.host.write(data);
  }

  async command(name: string, picker: RegExp): Promise<void> {
    await this.send(name);
    await until(() => this.lines().some((line) => line.includes(name)), 1500);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.shows(picker)) return;
      await this.send(KEY.enter);
      try {
        await until(() => this.shows(picker), 1500);
        return;
      } catch {
        if (!this.lines().some((line) => new RegExp(`^\\s*[›❯]\\s*${name}\\s*$`).test(line))) break;
      }
    }
    throw new DriverError(`${name} did not open.`);
  }

  async choose(picker: RegExp, matches: (label: string) => boolean): Promise<PickerRow> {
    let moved = 0;
    for (;;) {
      if (!this.shows(picker)) throw new DriverError("The picker closed unexpectedly.");
      const rows = pickerRows(this.lines());
      const selected = rows.find((row) => row.selected);
      const target = rows.find((row) => matches(row.label));
      if (selected && target && selected.index === target.index) return target;
      if (!selected || moved > 40) throw new DriverError("That option isn’t in the list.");
      const steps = target ? target.index - selected.index : 1;
      await this.send((steps > 0 ? KEY.down : KEY.up).repeat(Math.abs(steps)));
      moved += Math.abs(steps);
      await until(() => {
        const now = pickerRows(this.lines()).find((row) => row.selected);
        return now && now.index !== selected.index;
      }, 1500);
    }
  }

  async leave(...pickers: RegExp[]): Promise<void> {
    for (let i = 0; i < 4 && pickers.some((picker) => this.shows(picker)); i++) {
      await this.send(KEY.escape);
      await pause(150);
    }
  }
}

async function codexModel(session: Session, model: ModelChoice, effort?: string): Promise<void> {
  const wanted = effort && model.efforts.includes(effort) ? effort : model.defaultEffort;
  try {
    await session.command("/model", CODEX_ANY_MODELS);
    if (!session.shows(CODEX_MODELS)) {
      await until(() => pickerRows(session.lines()).length > 0, 3000);
      await session.choose(CODEX_QUICK_MODELS, (label) => words(label) === "allmodels");
      await session.send(KEY.enter);
      await until(() => session.shows(CODEX_MODELS), 3000);
    }
    await session.choose(CODEX_MODELS, (label) => words(label) === words(model.label));
    await session.send(KEY.right);
    await until(() => session.shows(CODEX_EFFORT), 3000);
    if (wanted) {
      const target = words(wanted);
      const visible = pickerRows(session.lines()).some((row) => words(row.label) === target);
      if (!visible) {
        await session.choose(CODEX_EFFORT, (label) => /^more reasoning/i.test(label));
        await session.send(KEY.enter);
        await until(
          () => pickerRows(session.lines()).some((row) => words(row.label) === target),
          3000,
        );
      }
      await session.choose(/\d+\.\s/, (label) => words(label) === target);
    }
    await session.send("s");
    await until(() => !session.shows(CODEX_EFFORT) && !session.shows(CODEX_ANY_MODELS), 3000);
  } catch (error) {
    await session.leave(CODEX_EFFORT, CODEX_ANY_MODELS);
    throw error;
  }
}

async function codexAccess(session: Session, access: AccessChoice): Promise<void> {
  const label = words(access.picker ?? access.label);
  try {
    await session.command("/permissions", CODEX_ACCESS);
    await until(() => pickerRows(session.lines()).length > 0, 4000);
    await session.choose(CODEX_ACCESS, (row) => words(row) === label);
    await session.send(KEY.enter);
    await until(() => !session.shows(CODEX_ACCESS), 3000);
  } catch (error) {
    await session.leave(CODEX_ACCESS);
    throw error;
  }
}

function claudeEffortPosition(lines: string[]): { current: string; levels: string[] } | undefined {
  const track = lines.findIndex((line) => line.includes("▲"));
  if (track < 0) return undefined;
  const marker = lines[track].indexOf("▲");
  const row = lines.slice(track + 1, track + 3).find((line) => /\blow\b.*\bhigh\b/.test(line));
  if (!row) return undefined;
  const levels: { name: string; center: number }[] = [];
  for (const match of row.matchAll(/\b(low|medium|high|xhigh|max)\b/g))
    levels.push({ name: match[1], center: match.index + match[1].length / 2 });
  if (!levels.length) return undefined;
  const nearest = levels.reduce((best, level) =>
    Math.abs(level.center - marker) < Math.abs(best.center - marker) ? level : best,
  );
  return { current: nearest.name, levels: levels.map((level) => level.name) };
}

async function claudeEffort(session: Session, effort: string): Promise<void> {
  try {
    await session.send("/effort");
    await until(() => session.lines().some((line) => line.includes("/effort")), 1500);
    await session.send(KEY.enter);
    let position = await until(() => claudeEffortPosition(session.lines()), 3000);
    const target = position.levels.indexOf(effort);
    if (target < 0) throw new DriverError(`This model doesn’t offer ${effort} effort.`);
    while (position.current !== effort) {
      const steps = target - position.levels.indexOf(position.current);
      await session.send((steps > 0 ? KEY.right : KEY.left).repeat(Math.abs(steps)));
      const before = position.current;
      position = await until(() => {
        const next = claudeEffortPosition(session.lines());
        return next && next.current !== before && next;
      }, 1500);
    }
    await session.send("s");
    await until(() => !session.shows(CLAUDE_EFFORT), 3000);
  } catch (error) {
    await session.leave(CLAUDE_EFFORT);
    throw error;
  }
}

export function claudeModelReply(lines: string[], command: string): "set" | "refused" | undefined {
  let echo = -1;
  lines.forEach((line, i) => {
    if (line.includes(command)) echo = i;
  });
  if (echo < 0) return undefined;
  for (const line of lines.slice(echo + 1)) {
    if (/\bSet model to\b|\bKept model\b/i.test(line)) return "set";
    if (/\b(?:invalid|unknown|not available)\b.*\bmodel\b/i.test(line)) return "refused";
  }
  return undefined;
}

async function claudeModel(session: Session, model: ModelChoice): Promise<void> {
  const command = "/model " + model.id;
  await session.send(command);
  await until(() => session.lines().some((line) => line.includes(command)), 1500);
  await session.send(KEY.enter);
  const outcome = await until(() => claudeModelReply(session.lines(), command), 5000);
  if (outcome === "refused") throw new DriverError(`Claude can’t use ${model.label} here.`);
}

async function claudeAccess(session: Session, host: DriverHost, access: string): Promise<void> {
  const read = () => {
    const screen = readConversation(host.term, "claude");
    if (screen.input === "unavailable" || screen.permission)
      throw new DriverError("Claude is waiting for an answer. Reply to it first.");
    return screen.footer?.access ?? "default";
  };
  const seen = new Set<string>();
  let current = read();
  while (current !== access) {
    if (seen.has(current)) throw new DriverError("That mode isn’t available in this session.");
    seen.add(current);
    await session.send(KEY.backTab);
    const before = current;
    current = await until(() => {
      const next = read();
      return next !== before && next;
    }, 1500);
  }
}

export async function applySetting(host: DriverHost, change: SettingChange): Promise<void> {
  if (host.agent === "agy") throw new DriverError("Change Antigravity settings in Terminal.");
  const session = new Session(host);
  if (host.agent === "codex") {
    if (change.kind === "access") return codexAccess(session, change.access);
    return codexModel(session, change.model, change.effort);
  }
  if (change.kind === "access") return claudeAccess(session, host, change.access.id);
  if (change.kind === "model") return claudeModel(session, change.model);
  if (!CLAUDE_LEVELS.includes(change.effort))
    throw new DriverError(`Claude doesn’t support ${change.effort} effort.`);
  return claudeEffort(session, change.effort);
}
