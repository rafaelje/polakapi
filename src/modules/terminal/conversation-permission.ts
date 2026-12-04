export interface PermissionPrompt {
  title: string;
  body: string;
  options: string[];
  selected: number;
  details?: string[];
  input?: number;
  tabs?: { label: string; done: boolean }[];
  cancel?: boolean;
}

const CLAUDE_FOOTER =
  /\b(?:enter to (?:select|confirm|submit|continue)|esc to (?:cancel|exit|go back|interrupt))\b/i;
const CLAUDE_OPTION = /^\s*(?:([❯›>])\s*)?(\d+)[.)]\s+(.*\S)\s*$/;
const CLAUDE_RULE = /^\s*[─━╌┄-]{3,}\s*$/;
const CLAUDE_TABS = /^\s*←(.*)→\s*$/;
const FREE_TEXT = /^(?:Type something\.?|Other)$/i;

function dedent(lines: string[]): string {
  const indent = Math.min(
    ...lines.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)![0].length),
  );
  return lines
    .map((line) => line.slice(Number.isFinite(indent) ? indent : 0))
    .join("\n")
    .trim();
}

export function claudePrompt(lines: string[]): PermissionPrompt | undefined {
  const rows = lines.map((line) => line.trimEnd());
  while (rows.length && !rows[rows.length - 1].trim()) rows.pop();
  const footer = rows.pop()?.trim();
  if (!footer || !CLAUDE_FOOTER.test(footer) || /esc to interrupt/i.test(footer)) return;
  let first = rows.length - 1;
  while (first >= Math.max(0, rows.length - 80) && CLAUDE_OPTION.exec(rows[first])?.[2] !== "1")
    first--;
  if (first < Math.max(0, rows.length - 80)) return;
  const options: string[] = [];
  const details: string[] = [];
  let selected = -1;
  for (const line of rows.slice(first)) {
    const option = CLAUDE_OPTION.exec(line);
    if (option && +option[2] === options.length + 1) {
      if (option[1]) {
        if (selected >= 0) return;
        selected = options.length;
      }
      options.push(option[3]);
      details.push("");
    } else if (line.trim() && !CLAUDE_RULE.test(line)) {
      const last = details.length - 1;
      details[last] = (details[last] ? details[last] + " " : "") + line.trim();
    }
  }
  if (selected < 0 || options.length < 2 || options.length > 9) return;
  let heading = first - 1;
  while (heading >= 0 && !rows[heading].trim()) heading--;
  if (heading < 0 || CLAUDE_RULE.test(rows[heading])) return;
  let top = heading - 1;
  while (top >= 0 && !CLAUDE_RULE.test(rows[top])) top--;
  if (top < 0) top = Math.max(-1, heading - 13);
  const context = rows.slice(top + 1, heading);
  const tabRow = context.findIndex((line) => CLAUDE_TABS.test(line));
  const tabs =
    tabRow < 0
      ? undefined
      : [...CLAUDE_TABS.exec(context[tabRow])![1].matchAll(/([☐☒✔✓□■])\s*([^☐☒✔✓□■]+)/g)].map(
          (match) => ({ label: match[2].trim(), done: !/[☐□]/.test(match[1]) }),
        );
  if (tabRow >= 0) context.splice(tabRow, 1);
  const input = options.findIndex((label) => FREE_TEXT.test(label));
  return {
    title: rows[heading].trim(),
    body: dedent(context),
    options,
    selected,
    ...(details.some(Boolean) ? { details } : {}),
    ...(input >= 0 ? { input } : {}),
    ...(tabs?.length ? { tabs } : {}),
    ...(/\besc\b/i.test(footer) ? { cancel: true } : {}),
  };
}

export function codexPermission(lines: string[]): PermissionPrompt | undefined {
  const rows = lines.map((line) => line.trim());
  while (rows.length && !rows[rows.length - 1]) rows.pop();
  const footer = rows.pop();
  if (
    !footer ||
    !/(?:enter|⏎|return)\s+(?:to\s+)?(?:continue|confirm|select|submit|accept)/i.test(footer)
  )
    return;
  const heading =
    /^(?:Folder access|Do you trust (?:the contents of )?this (?:directory|folder)\??|Would you like to (?:run the following command|(?:apply|make) (?:the )?(?:following |these )?(?:changes|edits).*)\??|Do you want to (?:allow|approve) .+\?)$/i;
  let start = rows.length - 1;
  while (start >= 0 && !heading.test(rows[start])) start--;
  if (start < 0) return;
  const title = rows[start],
    body: string[] = [],
    options: string[] = [];
  let selected = -1;
  for (const line of rows.slice(start + 1)) {
    const option = /^(?:([›❯>])\s*)?(\d+)[.)]\s+(.+)$/.exec(line);
    if (option) {
      if (+option[2] !== options.length + 1) return;
      if (option[1]) {
        if (selected >= 0) return;
        selected = options.length;
      }
      options.push(option[3]);
    } else if (options.length && line) {
      options[options.length - 1] += " " + line;
    } else if (!options.length) body.push(line);
  }
  if (selected < 0 || options.length < 2 || options.length > 9) return;
  return { title, body: body.join("\n").trim(), options, selected };
}

function identity(prompt: PermissionPrompt, answering?: number): string {
  const options = prompt.options.map((label, index) =>
    index === prompt.input || index === answering ? "" : label,
  );
  return JSON.stringify([prompt.title, prompt.body, options]);
}

function appearance(prompt: PermissionPrompt): string {
  return JSON.stringify({ ...prompt, selected: 0 });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ConversationPermission {
  readonly el = document.createElement("section");
  private key = "";
  private look = "";
  private busy = false;

  constructor(
    private readonly read: () => PermissionPrompt | undefined,
    private readonly write: (s: string) => Promise<void>,
    private readonly terminal: () => void,
    agent = "Codex",
  ) {
    this.el.className = "conversation-permission";
    this.el.setAttribute("aria-label", agent + " needs your answer");
    this.el.setAttribute("aria-live", "polite");
    this.el.hidden = true;
  }

  update(prompt?: PermissionPrompt): void {
    const look = prompt ? appearance(prompt) : "";
    if (look === this.look) return;
    this.look = look;
    const key = prompt ? identity(prompt) : "";
    this.key = key;
    this.el.hidden = !prompt;
    this.el.replaceChildren();
    if (!prompt) return;
    if (prompt.tabs) {
      const tabs = document.createElement("ol");
      tabs.className = "conversation-prompt-tabs";
      for (const tab of prompt.tabs) {
        const item = document.createElement("li");
        item.textContent = tab.label;
        if (tab.done) item.className = "is-done";
        tabs.append(item);
      }
      this.el.append(tabs);
    }
    const title = document.createElement("h3");
    title.textContent = prompt.title;
    this.el.append(title);
    if (prompt.body) {
      const body = document.createElement("div");
      body.className = "conversation-permission-context";
      body.textContent = prompt.body;
      this.el.append(body);
    }
    const actions = document.createElement("div");
    actions.className = "conversation-permission-actions";
    prompt.options.forEach((label, index) => {
      const number = document.createElement("span");
      number.className = "conversation-choice-key";
      number.textContent = String(index + 1);
      if (index === prompt.input) {
        const form = document.createElement("form");
        form.className = "conversation-choice conversation-choice-input";
        const field = document.createElement("input");
        field.type = "text";
        field.placeholder = "Type your own answer…";
        field.setAttribute("aria-label", "Your own answer");
        const send = document.createElement("button");
        send.type = "submit";
        send.textContent = "Send";
        form.append(number, field, send);
        form.onsubmit = (event) => {
          event.preventDefault();
          if (field.value.trim()) void this.choose(key, index, field.value.trim());
        };
        actions.append(form);
        return;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = "conversation-choice";
      const text = document.createElement("span");
      text.className = "conversation-choice-text";
      const name = document.createElement("span");
      name.className = "conversation-choice-label";
      name.textContent = label;
      text.append(name);
      const detail = prompt.details?.[index];
      if (detail) {
        const more = document.createElement("span");
        more.className = "conversation-choice-detail";
        more.textContent = detail;
        text.append(more);
      }
      button.append(number, text);
      button.onclick = () => void this.choose(key, index);
      actions.append(button);
    });
    const foot = document.createElement("div");
    foot.className = "conversation-permission-foot";
    if (prompt.cancel) {
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "conversation-prompt-cancel";
      cancel.textContent = "Cancel";
      cancel.onclick = () => {
        if (this.key === key && !this.busy) void this.write("\x1b").catch(() => {});
      };
      foot.append(cancel);
    }
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = "View in terminal";
    open.className = "conversation-open-native";
    open.onclick = this.terminal;
    foot.append(open);
    this.el.append(actions, foot);
  }

  private async choose(key: string, index: number, answer?: string): Promise<void> {
    if (this.busy || this.key !== key) return;
    const first = this.read();
    if (!first || identity(first) !== key) return;
    const answering = answer === undefined ? undefined : index;
    const expected = identity(first, answering);
    const current = () => {
      const p = this.read();
      return p && identity(p, answering) === expected ? p : undefined;
    };
    let p: PermissionPrompt | undefined = first;
    this.busy = true;
    const controls = this.el.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
      ".conversation-permission-actions :is(button, input)",
    );
    controls.forEach((control) => (control.disabled = true));
    try {
      while (p && p.selected !== index) {
        const next: number = p.selected + Math.sign(index - p.selected);
        await this.write(next > p.selected ? "\x1b[B" : "\x1b[A");
        const until = Date.now() + 1200;
        do {
          await wait(24);
          p = current();
        } while (p && p.selected !== next && Date.now() < until);
        if (p?.selected !== next) return;
      }
      if (current()?.selected === index) {
        if (answer !== undefined) {
          await this.write(answer);
          await wait(60);
          if (current()?.selected !== index) return;
        }
        await this.write("\r");
        const until = Date.now() + 1200;
        while (current() && Date.now() < until) await wait(30);
      }
    } catch {
      /* The native terminal can close while the question is open. */
    } finally {
      this.busy = false;
      controls.forEach((control) => (control.disabled = false));
    }
  }
}
