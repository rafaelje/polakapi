export interface PermissionPrompt {
  title: string;
  body: string;
  options: string[];
  selected: number;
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

function identity(prompt: PermissionPrompt): string {
  return JSON.stringify([prompt.title, prompt.body, prompt.options]);
}

export class ConversationPermission {
  readonly el = document.createElement("section");
  private key = "";
  private busy = false;

  constructor(
    private readonly read: () => PermissionPrompt | undefined,
    private readonly write: (s: string) => Promise<void>,
    private readonly terminal: () => void,
  ) {
    this.el.className = "conversation-permission";
    this.el.setAttribute("aria-label", "Codex permission request");
    this.el.hidden = true;
  }

  update(prompt?: PermissionPrompt): void {
    const key = prompt ? identity(prompt) : "";
    if (key === this.key) return;
    this.key = key;
    this.el.hidden = !prompt;
    this.el.replaceChildren();
    if (!prompt) return;
    const title = document.createElement("h3");
    title.textContent = prompt.title;
    const body = document.createElement("div");
    body.className = "conversation-permission-context";
    body.textContent = prompt.body;
    this.el.append(title, body);
    const actions = document.createElement("div");
    actions.className = "conversation-permission-actions";
    prompt.options.forEach((label, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.onclick = () => void this.choose(key, index);
      actions.append(button);
    });
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = "View in terminal";
    open.className = "conversation-open-native";
    open.onclick = this.terminal;
    this.el.append(actions, open);
  }

  private async choose(key: string, index: number): Promise<void> {
    if (this.busy) return;
    const current = () => {
      const p = this.read();
      return p && this.key === key && identity(p) === key ? p : undefined;
    };
    let p = current();
    if (!p) return;
    this.busy = true;
    const buttons = this.el.querySelectorAll<HTMLButtonElement>(
      ".conversation-permission-actions button",
    );
    buttons.forEach((b) => (b.disabled = true));
    try {
      while (p && p.selected !== index) {
        const next: number = p.selected + Math.sign(index - p.selected);
        await this.write(next > p.selected ? "\x1b[B" : "\x1b[A");
        const until = Date.now() + 1200;
        do {
          await new Promise((resolve) => setTimeout(resolve, 24));
          p = current();
        } while (p && p.selected !== next && Date.now() < until);
        if (p?.selected !== next) return;
      }
      if (current()?.selected === index) {
        await this.write("\r");
        const until = Date.now() + 1200;
        while (current() && Date.now() < until)
          await new Promise((resolve) => setTimeout(resolve, 30));
      }
    } catch {
      /* The native terminal can close while the question is open. */
    } finally {
      this.busy = false;
      buttons.forEach((b) => (b.disabled = false));
    }
  }
}
