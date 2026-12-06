import type { SettingChange } from "./conversation-driver";
import type { ConversationAgent } from "./conversation-screen";
import {
  accessChoice,
  accessOptions,
  effortLabel,
  findModel,
  type AccessChoice,
  type ConversationSettings,
  type ModelChoice,
} from "./conversation-settings";

const SVG = "http://www.w3.org/2000/svg";
const SHIELD = "M8 1.8 13 3.8v3.6c0 3.1-2.1 5.6-5 6.8-2.9-1.2-5-3.7-5-6.8V3.8z";

export const ICONS = {
  image: [
    "M3.2 2.8h9.6a1.4 1.4 0 0 1 1.4 1.4v7.6a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4V4.2a1.4 1.4 0 0 1 1.4-1.4z",
    "M5.7 7.3a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4z",
    "M2 11.4 5.5 8.2l2.6 2.4 1.9-1.7 4.1 3.6",
  ],
  send: ["M8 13V3.5", "M3.8 7.5 8 3.3l4.2 4.2"],
  chevron: ["M4.5 6.2 8 9.7l3.5-3.5"],
  check: ["M3.4 8.4 6.5 11.4 12.6 4.8"],
  shield: [SHIELD],
  shieldCheck: [SHIELD, "M5.9 8.1 7.4 9.6l2.8-3"],
  pencil: ["M10.2 2.8 13.2 5.8 5.8 13.2H2.8v-3z", "M8.8 4.2l3 3"],
  plan: ["M6 4.2h7", "M6 8h7", "M6 11.8h7", "M3 4.2h.01", "M3 8h.01", "M3 11.8h.01"],
  eye: [
    "M1.6 8S4 3.6 8 3.6 14.4 8 14.4 8 12 12.4 8 12.4 1.6 8 1.6 8z",
    "M8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6z",
  ],
  alert: ["M8 2.2 14.2 13H1.8z", "M8 6.4v3.1", "M8 11.3h.01"],
};

const accessIcons: Record<string, string[]> = {
  default: ICONS.shield,
  "workspace-write": ICONS.shield,
  acceptEdits: ICONS.pencil,
  plan: ICONS.plan,
  auto: ICONS.shieldCheck,
  "auto-review": ICONS.shieldCheck,
  "read-only": ICONS.eye,
};

export function icon(paths: string[], className?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  for (const d of paths) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function accessIcon(choice: AccessChoice | undefined): SVGSVGElement {
  return icon(choice?.risky ? ICONS.alert : (accessIcons[choice?.id ?? ""] ?? ICONS.shield));
}

const fallbackEfforts: Record<ConversationAgent, string[]> = {
  agy: [],
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: [],
};

const shortEfforts: Record<string, string> = { medium: "Med", xhigh: "XHigh", minimal: "Min" };

export interface ControlsState {
  active: ConversationSettings;
  defaults: ConversationSettings;
  models: ModelChoice[];
  loaded: boolean;
  unavailable?: string;
}

let menus = 0;

class Menu {
  readonly el = document.createElement("div");
  private readonly native = "showPopover" in this.el;

  constructor(
    readonly button: HTMLButtonElement,
    label: string,
    private readonly render: () => void,
  ) {
    this.el.className = "conversation-menu";
    this.el.id = "conversation-menu-" + ++menus;
    this.el.setAttribute("role", "dialog");
    this.el.setAttribute("aria-label", label);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", this.el.id);
    button.setAttribute("aria-expanded", "false");
    if (this.native) {
      this.el.popover = "auto";
      button.popoverTargetElement = this.el;
      this.el.addEventListener("beforetoggle", (event) => {
        if ((event as ToggleEvent).newState === "open") this.prepare();
      });
      this.el.addEventListener("toggle", (event) => {
        this.opened((event as ToggleEvent).newState === "open");
      });
    } else {
      this.el.hidden = true;
      button.addEventListener("click", () => (this.open ? this.close() : this.show()));
      document.addEventListener("pointerdown", (event) => {
        if (this.open && !this.el.contains(event.target as Node) && event.target !== button)
          this.close();
      });
    }
    this.el.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      this.close();
      button.focus();
    });
  }

  get open(): boolean {
    return this.button.getAttribute("aria-expanded") === "true";
  }

  private show(): void {
    this.prepare();
    this.el.hidden = false;
    this.opened(true);
  }

  close(): void {
    if (!this.open) return;
    if (this.native) this.el.hidePopover();
    else {
      this.el.hidden = true;
      this.opened(false);
    }
  }

  private prepare(): void {
    this.render();
    const rect = this.button.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    const width = Math.min(328, clientWidth - 16);
    this.el.style.width = width + "px";
    this.el.style.left = Math.max(8, Math.min(rect.left - 6, clientWidth - width - 8)) + "px";
    this.el.style.bottom = Math.max(8, clientHeight - rect.top + 8) + "px";
    this.el.style.maxHeight = Math.max(160, rect.top - 24) + "px";
  }

  private opened(open: boolean): void {
    this.button.setAttribute("aria-expanded", String(open));
    if (open)
      (
        this.el.querySelector<HTMLInputElement>("input:checked:not(:disabled)") ??
        this.el.querySelector<HTMLInputElement>("input:not(:disabled)") ??
        this.el
      ).focus({ preventScroll: true });
  }
}

export class ConversationControls {
  readonly model = document.createElement("button");
  readonly access = document.createElement("button");
  private readonly modelMenu: Menu;
  private readonly accessMenu: Menu;
  private state: ControlsState = { active: {}, defaults: {}, models: [], loaded: false };
  private busy: string | null = null;
  private readonly name: string;

  constructor(
    private readonly agent: ConversationAgent,
    host: HTMLElement,
    private readonly apply: (change: SettingChange) => Promise<void>,
  ) {
    this.name = agent === "claude" ? "Claude" : agent === "agy" ? "Antigravity" : "Codex";
    for (const button of [this.model, this.access]) {
      button.type = "button";
      button.className = "conversation-pick";
    }
    this.model.classList.add("conversation-pick-model");
    this.access.classList.add("conversation-pick-access");
    this.modelMenu = new Menu(this.model, "Model and effort", () => this.renderModelMenu());
    this.accessMenu = new Menu(this.access, "Access", () => this.renderAccessMenu());
    host.append(this.modelMenu.el, this.accessMenu.el);
    this.paintButtons();
    this.model.hidden = this.access.hidden = agent === "agy";
  }

  update(state: ControlsState): void {
    const modelsChanged = state.models !== this.state.models || state.loaded !== this.state.loaded;
    this.state = state;
    this.paintButtons();
    if (this.modelMenu.open) {
      if (modelsChanged) this.renderModelMenu();
      else this.syncMenu(this.modelMenu.el);
    }
    if (this.accessMenu.open) this.syncMenu(this.accessMenu.el);
  }

  private current() {
    const { active, defaults, models } = this.state;
    const modelName = active.model ?? defaults.model;
    const model = findModel(models, modelName);
    let effort = (active.effort ?? defaults.effort)?.toLowerCase();
    if (effort === "default") effort = model?.defaultEffort ?? effort;
    const efforts = model ? model.efforts : fallbackEfforts[this.agent];
    const access = accessChoice(this.agent, active.access ?? defaults.access);
    return { modelName, model, effort, efforts, access };
  }

  private paintButtons(): void {
    const { modelName, model, effort, access } = this.current();
    const name = document.createElement("span");
    name.className = "conversation-pick-name";
    name.textContent = model?.label ?? modelName ?? "Model";
    const parts: Node[] = [name];
    if (effort) {
      const detail = document.createElement("span");
      detail.className = "conversation-pick-detail";
      detail.textContent = effortLabel(effort);
      parts.push(detail);
    }
    this.model.replaceChildren(...parts, icon(ICONS.chevron, "conversation-pick-chevron"));
    this.model.title = `Model: ${name.textContent}${effort ? ", " + effortLabel(effort) + " effort" : ""}`;
    this.model.setAttribute("aria-label", this.model.title);

    const accessName = document.createElement("span");
    accessName.className = "conversation-pick-name";
    accessName.textContent = access?.label ?? "Access";
    this.access.replaceChildren(
      accessIcon(access),
      accessName,
      icon(ICONS.chevron, "conversation-pick-chevron"),
    );
    this.access.classList.toggle("conversation-pick-risky", !!access?.risky);
    this.access.title = `Access: ${accessName.textContent}`;
    this.access.setAttribute("aria-label", this.access.title);
    for (const button of [this.model, this.access])
      button.toggleAttribute("aria-busy", this.busy !== null);
  }

  private renderModelMenu(): void {
    const { modelName, model, effort, efforts } = this.current();
    const group = "model-" + this.modelMenu.el.id;
    const models = this.state.models.length
      ? this.state.models
      : modelName
        ? [{ id: modelName, label: modelName, efforts: [] } as ModelChoice]
        : [];
    const list = this.fieldset("Model");
    for (const choice of models) {
      list.append(
        this.option(group, choice.id, choice.label, choice.description, choice === model, () =>
          this.run({ kind: "model", model: choice, effort }, `Switching to ${choice.label}…`),
        ),
      );
    }
    if (!this.state.models.length) list.disabled = true;
    const parts: HTMLElement[] = [list];
    if (efforts.length) {
      const set = this.fieldset("Effort");
      set.classList.add("conversation-effort");
      const track = document.createElement("div");
      track.className = "conversation-segments";
      track.style.setProperty("--segments", String(efforts.length));
      for (const level of efforts) {
        const input = this.radio("effort-" + this.modelMenu.el.id, level, level === effort);
        input.setAttribute("aria-label", effortLabel(level));
        input.onchange = () => {
          const target = model ?? findModel(this.state.models, modelName);
          if (target || this.agent === "claude")
            void this.run(
              { kind: "effort", model: target ?? { id: "", label: "", efforts }, effort: level },
              `Setting ${effortLabel(level).toLowerCase()} effort…`,
            );
        };
        const segment = document.createElement("label");
        const text = document.createElement("span");
        text.textContent = shortEfforts[level] ?? effortLabel(level);
        segment.title = effortLabel(level);
        segment.append(input, text);
        track.append(segment);
      }
      if (this.agent === "codex" && !model) set.disabled = true;
      set.append(track);
      parts.push(set);
    }
    parts.push(
      this.note(
        !this.state.loaded
          ? "Loading models…"
          : !this.state.models.length
            ? `${this.name} didn’t list its models. Change the model in Terminal.`
            : this.agent === "claude"
              ? "A new model also becomes Claude’s default for new sessions. Effort changes apply to this session only."
              : "Changes apply to this session only.",
      ),
    );
    this.modelMenu.el.replaceChildren(this.status(), ...parts);
    this.syncMenu(this.modelMenu.el);
  }

  private renderAccessMenu(): void {
    const { access } = this.current();
    const group = "access-" + this.accessMenu.el.id;
    const list = this.fieldset("Access");
    for (const choice of accessOptions(this.agent, access?.id)) {
      const option = this.option(
        group,
        choice.id,
        choice.label,
        choice.description,
        choice.id === access?.id,
        () => this.run({ kind: "access", access: choice }, `Switching to ${choice.label}…`),
      );
      option.prepend(accessIcon(choice));
      option.classList.toggle("conversation-option-risky", !!choice.risky);
      list.append(option);
    }
    this.accessMenu.el.replaceChildren(
      this.status(),
      list,
      this.note(
        this.agent === "claude"
          ? "Applies to this session. Same as Shift+Tab in Terminal."
          : "Applies to this session only.",
      ),
    );
    this.syncMenu(this.accessMenu.el);
  }

  private fieldset(legend: string): HTMLFieldSetElement {
    const set = document.createElement("fieldset");
    const title = document.createElement("legend");
    title.textContent = legend;
    set.append(title);
    return set;
  }

  private radio(group: string, value: string, checked: boolean): HTMLInputElement {
    const input = document.createElement("input");
    input.type = "radio";
    input.name = group;
    input.value = value;
    input.checked = checked;
    input.defaultChecked = checked;
    return input;
  }

  private option(
    group: string,
    value: string,
    label: string,
    description: string | undefined,
    checked: boolean,
    choose: () => Promise<void>,
  ): HTMLLabelElement {
    const option = document.createElement("label");
    option.className = "conversation-option";
    const input = this.radio(group, value, checked);
    input.onchange = () => void choose();
    const text = document.createElement("span");
    text.className = "conversation-option-text";
    const name = document.createElement("span");
    name.className = "conversation-option-name";
    name.textContent = label;
    text.append(name);
    if (description) {
      const detail = document.createElement("span");
      detail.className = "conversation-option-detail";
      detail.textContent = description;
      text.append(detail);
    }
    option.append(input, text, icon(ICONS.check, "conversation-option-check"));
    return option;
  }

  private note(text: string): HTMLElement {
    const note = document.createElement("p");
    note.className = "conversation-menu-note";
    note.textContent = text;
    return note;
  }

  private status(): HTMLElement {
    const status = document.createElement("p");
    status.className = "conversation-menu-status";
    status.setAttribute("role", "status");
    return status;
  }

  private syncMenu(menu: HTMLElement): void {
    const blocked = this.busy ?? this.state.unavailable ?? "";
    const status = menu.querySelector(".conversation-menu-status");
    if (status && status.textContent !== blocked) status.textContent = blocked;
    menu.classList.toggle("conversation-menu-busy", this.busy !== null);
    const { model, effort, access } = this.current();
    for (const input of menu.querySelectorAll<HTMLInputElement>("input[type=radio]")) {
      input.disabled = !!blocked;
      const field = input.name.split("-")[0];
      const value = field === "model" ? model?.id : field === "effort" ? effort : access?.id;
      if (this.busy === null) input.checked = input.value === value;
    }
  }

  private async run(change: SettingChange, progress: string): Promise<void> {
    if (this.busy !== null || this.state.unavailable) return;
    this.busy = progress;
    this.paintButtons();
    for (const menu of [this.modelMenu, this.accessMenu]) this.syncMenu(menu.el);
    try {
      await this.apply(change);
    } finally {
      this.busy = null;
      this.paintButtons();
      if (this.modelMenu.open) this.renderModelMenu();
      if (this.accessMenu.open) this.renderAccessMenu();
    }
  }
}
