import { followAppearance } from "../settings/appearance-preferences";
import { ConversationPermission } from "./conversation-permission";
import { SlashMenu, type SlashCommand } from "./conversation-slash";
import { invoke } from "../../shared/tauri/invoke";
import { ConversationTimeline } from "./conversation-timeline";
import {
  codexTitleSettings,
  type ConversationDefaults,
  type ConversationSettings,
  type ModelChoice,
} from "./conversation-settings";
import { ConversationControls, icon, ICONS } from "./conversation-controls";
import { applySetting, type SettingChange } from "./conversation-driver";
import { activityElement } from "./conversation-activity";
import { appendMessageImages, PREVIEW_EVENT, splitImages } from "./conversation-images";
import { ConversationFileLinks } from "./conversation-file-links";
import { linkify } from "./conversation-links";
import { ConversationHistory, withLiveTurns } from "./conversation-history";
import { ConversationContext } from "./conversation-context";
import type { Terminal } from "@xterm/xterm";
import { cliLogo } from "../../shared/cli-logos";
import { isMacPlatform } from "../../shared/keyboard/shortcuts";
import { showToast } from "../../shared/ui/toast";
import {
  conversationInput,
  ConversationViewport,
  readConversation,
  type ConversationAgent,
  type ConversationScreen,
  type ConversationTurn,
} from "./conversation-screen";
import {
  imageButton,
  renderConversationText,
  renderMarkdown,
  updateConversationMessage,
  type ConversationImage,
} from "./conversation-content";
import { formatPathsForShell } from "./terminal-drop";
import {
  extractPastedImage,
  formatImagePathForShell,
  savePastedImage,
} from "./terminal-image-paste";
import { registerPaneDraft, type DraftInsertResult } from "./pane-input";
import { agentPhase, watchAgentPhase } from "./agent-state";
import "./pane-conversation.css";
import "./conversation-menu.css";
import "./conversation-activity.css";

const HOOK_QUIET_MS = 4000;

const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg)$/i;
const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
};

interface ConversationHost {
  ptyId: string;
  codexTitle?: () => string | null;
  pane: HTMLElement;
  body: HTMLElement;
  menu: HTMLElement;
  term: Terminal;
  agent: ConversationAgent;
  write(data: string): Promise<void>;
}

export class PaneConversation {
  private readonly view = document.createElement("section");
  private readonly toggle = document.createElement("button");
  private readonly history: HTMLElement;
  private readonly greeting: HTMLElement;
  private readonly timeline: ConversationTimeline;
  private readonly files: ConversationFileLinks;
  private readonly nativePreview = document.createElement("pre");
  private readonly permission: ConversationPermission;
  private readonly slash: SlashMenu;
  private defaults: ConversationSettings = {};
  private models: ModelChoice[] = [];
  private modelsLoaded = false;
  private defaultsRequested = false;
  private readonly controls: ConversationControls;
  private chosen: ConversationSettings = {};
  private chosenAgainst: ConversationSettings = {};
  private driving = false;
  private quietSince = 0;
  private quietTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly unwatchPhase: () => void;
  private readonly input: HTMLTextAreaElement;
  private readonly submit: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly attachments: HTMLElement;
  private readonly dialog: HTMLDialogElement;
  private readonly mac = isMacPlatform();
  private readonly saved: ConversationHistory;
  private readonly context?: ConversationContext;
  private live: ConversationTurn[] = [];
  private readonly viewport = new ConversationViewport();
  private draftImages: ConversationImage[] = [];
  private readonly images = new Map<string, ConversationImage>();
  private available = false;
  private selected = true;
  private ready = false;
  private sending = false;
  private pendingImages = 0;
  private disposed = false;
  private name: string;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: ConversationHost) {
    this.files = new ConversationFileLinks(host.ptyId);
    this.saved = new ConversationHistory(
      host.ptyId,
      () => this.changed(),
      () => this.view.isConnected && !document.hidden,
      host.agent === "codex" && host.codexTitle
        ? () => codexTitleSettings(host.codexTitle!()).id
        : undefined,
    );
    followAppearance();
    const name = (this.name =
      host.agent === "claude" ? "Claude" : host.agent === "agy" ? "Antigravity" : "Codex");
    this.view.className = "pane-conversation";
    this.view.setAttribute("aria-label", name + " conversation");
    this.view.hidden = true;
    this.view.innerHTML = `
      <div class="conversation-scroll"><div class="conversation-page">
        <h2 class="conversation-greeting">What’s on your mind?</h2>
        <div class="conversation-turns" role="log" aria-label="Messages" aria-live="polite" aria-relevant="additions"></div>
      </div></div>
      <div class="conversation-foot"><div class="conversation-controls">
        <div class="conversation-status" role="status"></div>
        <div class="conversation-compose">
          <div class="conversation-attachments"></div>
          <textarea rows="1" aria-label="Message" placeholder="Describe a task or ask a question"></textarea>
          <div class="conversation-toolbar">
            <button type="button" class="conversation-add" aria-label="Attach image" title="Attach image"></button>
            <button type="button" class="conversation-send" aria-label="Send message" title="Send message (Enter)"></button>
          </div>
        </div>
        <input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/bmp,image/tiff,image/svg+xml" multiple hidden>
      </div></div>
      <dialog class="conversation-preview" aria-label="Image preview"><button type="button" aria-label="Close preview">×</button><img alt=""></dialog>`;
    this.permission = new ConversationPermission(
      () =>
        this.visible && !this.disposed
          ? readConversation(this.host.term, this.host.agent).permission
          : undefined,
      (data) => this.host.write(data),
      () => this.flip(),
      this.name,
    );
    this.nativePreview.className = "conversation-native-preview";
    this.nativePreview.setAttribute("aria-label", "Live terminal screen");
    this.nativePreview.hidden = true;
    this.view.querySelector(".conversation-status")!.before(this.permission.el, this.nativePreview);
    this.history = this.view.querySelector(".conversation-scroll")!;
    this.greeting = this.view.querySelector("h2")!;
    const logo = cliLogo(host.agent, 24);
    if (logo) this.greeting.prepend(logo);
    this.timeline = new ConversationTimeline(
      this.view.querySelector(".conversation-turns")!,
      (turn, existing) => this.renderTurn(turn, existing),
    );
    this.attachments = this.view.querySelector(".conversation-attachments")!;
    this.input = this.view.querySelector("textarea")!;
    this.submit = this.view.querySelector(".conversation-send")!;
    this.status = this.view.querySelector(".conversation-status")!;
    this.dialog = this.view.querySelector("dialog")!;
    this.dialog.querySelector("button")!.onclick = () => this.dialog.close();
    this.dialog.onclick = (e) => {
      if (e.target === this.dialog) this.dialog.close();
    };
    this.view.addEventListener(PREVIEW_EVENT, (event) =>
      this.preview((event as CustomEvent<ConversationImage>).detail),
    );
    const add = this.view.querySelector<HTMLButtonElement>(".conversation-add")!;
    add.append(icon(ICONS.image));
    this.submit.append(icon(ICONS.send));
    this.controls = new ConversationControls(host.agent, this.view, (change) =>
      this.applySetting(change),
    );
    add.after(this.controls.model, this.controls.access);
    if (host.agent !== "agy") {
      this.context = new ConversationContext();
      this.submit.before(this.context.el);
    }
    this.toggle.type = "button";
    this.toggle.className = "conversation-toggle";
    this.toggle.title = "Switch conversation view (" + (this.mac ? "⌘E" : "Ctrl+Shift+E") + ")";
    this.toggle.setAttribute("aria-keyshortcuts", this.mac ? "Meta+E" : "Control+Shift+E");
    this.toggle.onclick = () => this.flip();
    host.menu.before(this.toggle);
    host.body.after(this.view);
    host.pane.addEventListener("keydown", this.handleShortcut, true);
    registerPaneDraft(host.pane, this);
    this.unwatchPhase = watchAgentPhase(host.ptyId, () => this.changed());
    const picker = this.view.querySelector<HTMLInputElement>('input[type="file"]')!;
    add.onclick = () => picker.click();
    picker.onchange = () => {
      for (const file of Array.from(picker.files ?? [])) void this.attachImage(file);
      picker.value = "";
    };
    this.input.onpaste = (event) => {
      const image = extractPastedImage(event.clipboardData);
      if (!image) return;
      event.preventDefault();
      void this.attachImage(image);
    };
    this.slash = new SlashMenu(
      this.input,
      host.agent,
      () =>
        invoke<SlashCommand[]>(
          "conversation_commands",
          { ptyId: host.ptyId, agent: host.agent },
          { toastOnError: false },
        ),
      () => void this.send(),
    );
    this.view.querySelector(".conversation-compose")!.append(this.slash.el);
    this.input.oninput = () => this.updateDraft();
    this.input.onkeydown = (event) => {
      if (this.slash.handleKey(event)) return;
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.isComposing ||
        event.keyCode === 229
      )
        return;
      event.preventDefault();
      if (!event.repeat) void this.send();
    };
    this.submit.onclick = () => void this.send();
    this.applyView();
  }

  get visible(): boolean {
    return this.available && this.selected;
  }

  setAvailable(value: boolean): void {
    if (this.available === value) return;
    this.available = value;
    this.applyView();
  }

  readonly handleShortcut = (event: KeyboardEvent): void => {
    if (
      !this.available ||
      this.dialog.open ||
      event.isComposing ||
      event.altKey ||
      event.key.toLowerCase() !== "e"
    )
      return;
    const matches = this.mac
      ? event.metaKey && !event.ctrlKey && !event.shiftKey
      : event.ctrlKey && event.shiftKey && !event.metaKey;
    if (!matches) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) this.flip();
  };

  private flip(): void {
    this.selected = !this.selected;
    this.applyView();
    if (this.visible) this.focus();
    else this.host.term.focus();
  }

  private applyView(): void {
    const visible = this.visible;
    this.toggle.hidden = !this.available;
    this.toggle.textContent = visible ? "Terminal" : "Chat";
    this.toggle.setAttribute("aria-label", visible ? "Show terminal" : "Show conversation");
    this.view.hidden = !visible;
    this.host.pane.classList.toggle("pane--conversation", visible);
    this.host.body.inert = visible;
    this.saved.setActive(visible && this.host.agent !== "agy");
    if (visible) {
      this.refresh();
      this.updateDraft();
    } else if (this.dialog.open) this.dialog.close();
  }

  focus(): void {
    this.input.focus({ preventScroll: true });
  }

  insertDraft(text: string): DraftInsertResult {
    const state = this.draftState();
    if (state !== "inserted") return state;
    this.input.setRangeText(text, this.input.selectionStart, this.input.selectionEnd, "end");
    this.updateDraft();
    this.focus();
    return "inserted";
  }

  dropPaths(paths: readonly string[]): DraftInsertResult {
    const state = this.draftState();
    if (state !== "inserted") return state;
    const images = paths.filter((path) => IMAGE_PATH.test(path));
    const others = paths.filter((path) => !IMAGE_PATH.test(path));
    if (others.length) this.insertDraft(formatPathsForShell(others));
    for (const path of images) void this.attachPath(path);
    this.focus();
    return "inserted";
  }

  private draftState(): DraftInsertResult {
    if (!this.visible || this.disposed) return "hidden";
    if (!this.input.disabled && !this.input.readOnly) return "inserted";
    showToast(
      this.input.disabled
        ? "Answer the prompt before adding to your message."
        : "Wait for the message to finish sending.",
      "warning",
    );
    return "blocked";
  }

  outputChanged(): void {
    this.saved.outputChanged();
    this.changed();
  }

  changed(): void {
    if (
      this.timer !== undefined ||
      this.disposed ||
      (!this.visible && this.host.term.buffer.active.type !== "alternate")
    )
      return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.refresh();
      },
      this.visible ? 80 : 140,
    );
  }

  private refresh(): void {
    if (this.driving) return;
    const screen = readConversation(this.host.term, this.host.agent, this.viewport);
    const { input } = screen;
    if (input !== "unavailable") this.live = screen.turns;
    if (!this.visible) return;
    const turns = withLiveTurns(this.saved.turns, this.live, this.host.agent === "claude");
    this.context?.update(this.saved.context, screen.contextPercent);
    this.ready = input === "ready";
    const working = this.agentWorking(screen);
    const blocked = agentPhase(this.host.ptyId) === "blocked";
    this.permission.update(screen.permission);
    this.nativePreview.hidden = !screen.nativeScreen;
    if (this.nativePreview.textContent !== (screen.nativeScreen ?? ""))
      updateConversationMessage(
        this.nativePreview,
        linkify(screen.nativeScreen ?? "", undefined, "block"),
      );
    this.input.disabled = !!screen.permission;
    const showWorking = this.ready && working && !screen.permission;
    this.status.classList.toggle("is-working", showWorking);
    const status = showWorking
      ? "Working…"
      : screen.permission || this.ready
        ? ""
        : input === "terminal-draft"
          ? "Finish the draft in Terminal to send a new message here."
          : blocked
            ? `${this.name} is asking for permission. Answer it in Terminal (${this.mac ? "⌘E" : "Ctrl+Shift+E"}).`
            : "Open Terminal to continue when the agent needs input.";
    if (this.status.textContent !== status) this.status.textContent = status;
    this.updateSend();
    const follow =
      this.history.scrollHeight - this.history.scrollTop - this.history.clientHeight < 64;
    if (!this.defaultsRequested && this.host.agent !== "agy") {
      this.defaultsRequested = true;
      void invoke<ConversationDefaults>(
        "agent_conversation_defaults",
        { ptyId: this.host.ptyId },
        { toastOnError: false },
      )
        .then((values) => {
          const { models = [], ...defaults } = values ?? {};
          this.defaults = defaults;
          this.models = models;
        })
        .catch(() => {
          /* Live session settings remain available. */
        })
        .finally(() => {
          this.modelsLoaded = true;
          this.changed();
        });
    }
    const native =
      this.host.agent === "codex"
        ? codexTitleSettings(this.host.codexTitle?.() ?? null).settings
        : {};
    for (const field of Object.keys(this.chosen) as (keyof ConversationSettings)[])
      if (this.saved.settings[field] !== this.chosenAgainst[field]) delete this.chosen[field];
    const active = {
      ...screen.banner,
      ...this.saved.settings,
      ...this.chosen,
      ...native,
      ...screen.footer,
    };
    if (
      active.effort === "default" &&
      this.defaults.model?.toLowerCase() === active.model?.toLowerCase() &&
      this.defaults.effort
    )
      delete active.effort;
    this.controls.update({
      active,
      defaults: this.defaults,
      models: this.models,
      loaded: this.modelsLoaded,
      unavailable:
        this.ready && !working
          ? undefined
          : working
            ? `Available when ${this.name} finishes the current task.`
            : `Available when ${this.name} is waiting for your message.`,
    });
    const changed = this.timeline.update(turns, working, this.saved.sessionKey);
    this.greeting.hidden = !!turns.length;
    if (follow && changed) this.history.scrollTop = this.history.scrollHeight;
  }

  private agentWorking(screen: ConversationScreen): boolean {
    const phase = agentPhase(this.host.ptyId);
    if (!phase) return !!screen.working;
    if (phase !== "working" || screen.working || screen.input !== "ready") {
      this.quietSince = 0;
      return phase === "working";
    }
    const now = Date.now();
    this.quietSince ||= now;
    const left = HOOK_QUIET_MS - (now - this.quietSince);
    if (left <= 0) return false;
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => this.changed(), left + 20);
    return true;
  }

  private renderTurn(
    turn: ConversationTurn,
    message = document.createElement("article"),
  ): HTMLElement {
    message.className = "conversation-message conversation-" + turn.role;
    if (turn.role === "user" || turn.role === "assistant") {
      message.setAttribute("aria-label", turn.role === "user" ? "You" : this.host.agent);
      const { text, paths } = splitImages(turn.text);
      if (turn.role === "assistant") renderMarkdown(message, text, this.files);
      else updateConversationMessage(message, renderConversationText(text, false, this.files));
      appendMessageImages(message, text, paths, this.images, (path) => this.files.locate(path));
      if (turn.role === "user") {
        for (const image of this.images.values()) {
          if (turn.text.includes(image.path))
            message.append(imageButton(image, (item) => this.preview(item)));
        }
      }
    } else {
      message.append(activityElement(turn, this.files));
    }
    return message;
  }

  private updateDraft(): void {
    this.input.style.height = "auto";
    this.input.style.height = Math.min(160, this.input.scrollHeight) + "px";
    this.updateSend();
  }

  private updateSend(): void {
    this.submit.disabled =
      !this.ready ||
      this.sending ||
      this.pendingImages > 0 ||
      (!this.input.value.trim() && !this.draftImages.length);
  }

  private async applySetting(change: SettingChange): Promise<void> {
    this.refresh();
    if (!this.ready || this.driving) return;
    this.driving = true;
    try {
      await applySetting(
        { term: this.host.term, agent: this.host.agent, write: (data) => this.host.write(data) },
        change,
      );
      const values: ConversationSettings =
        change.kind === "access"
          ? { access: change.access.id }
          : change.kind === "effort"
            ? { effort: change.effort }
            : { model: change.model.id };
      for (const field of Object.keys(values) as (keyof ConversationSettings)[]) {
        this.chosen[field] = values[field];
        this.chosenAgainst[field] = this.saved.settings[field];
      }
    } catch (error) {
      showToast(
        `${error instanceof Error ? error.message : "That change didn’t apply."} Try it in Terminal (${this.mac ? "⌘E" : "Ctrl+Shift+E"}).`,
        "error",
      );
    } finally {
      this.driving = false;
      this.refresh();
    }
  }

  private async send(): Promise<void> {
    if (!this.visible || this.sending) return;
    this.refresh();
    if (this.submit.disabled) return;
    this.sending = true;
    this.input.readOnly = true;
    this.updateSend();
    const images = [...this.draftImages];
    try {
      const text = [
        this.input.value.trim(),
        ...images.map((image) => formatImagePathForShell(image.path).trimEnd()),
      ]
        .filter(Boolean)
        .join("\n");
      await this.host.write(conversationInput(text));
      this.input.value = "";
      this.slash.close();
      const sent = new Set(images);
      this.draftImages = this.draftImages.filter((image) => !sent.has(image));
      this.renderAttachments();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not send message", "error");
    } finally {
      this.sending = false;
      this.input.readOnly = false;
      this.updateDraft();
    }
  }

  private async attachImage(file: File): Promise<void> {
    this.pendingImages++;
    this.updateSend();
    try {
      const path = await savePastedImage(file);
      if (this.disposed) return;
      this.addImage({ path, name: file.name || "Pasted image", url: URL.createObjectURL(file) });
    } catch (error) {
      console.error("Could not attach conversation image", error);
    } finally {
      this.pendingImages--;
      this.updateSend();
    }
  }

  private async attachPath(path: string): Promise<void> {
    if (this.draftImages.some((image) => image.path === path)) return;
    this.pendingImages++;
    this.updateSend();
    try {
      const bytes = await invoke<ArrayBuffer>(
        "read_dropped_image",
        { path },
        { errorMessage: "Couldn’t attach that image" },
      );
      if (this.disposed) return;
      const extension = IMAGE_PATH.exec(path)![1].toLowerCase();
      const type = IMAGE_TYPES[extension] ?? "image/" + extension;
      const name = path.split(/[\\/]/).pop() || "Image";
      this.addImage({ path, name, url: URL.createObjectURL(new Blob([bytes], { type })) });
    } catch (error) {
      console.error("Could not attach dropped image", error);
    } finally {
      this.pendingImages--;
      this.updateSend();
    }
  }

  private addImage(image: ConversationImage): void {
    this.images.set(image.path, image);
    this.draftImages.push(image);
    this.renderAttachments();
  }

  private renderAttachments(): void {
    this.attachments.replaceChildren();
    for (const image of this.draftImages) {
      const tile = document.createElement("span");
      const remove = document.createElement("button");
      remove.className = "conversation-remove";
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "Remove " + image.name);
      remove.onclick = () => {
        this.draftImages = this.draftImages.filter((item) => item !== image);
        this.images.delete(image.path);
        URL.revokeObjectURL(image.url);
        this.renderAttachments();
        this.updateSend();
        this.focus();
      };
      tile.append(
        imageButton(image, (item) => this.preview(item)),
        remove,
      );
      this.attachments.append(tile);
    }
  }

  private preview(image: ConversationImage): void {
    const img = this.dialog.querySelector("img")!;
    img.src = image.url;
    img.alt = image.name;
    this.dialog.showModal();
  }

  dispose(): void {
    this.disposed = true;
    this.available = false;
    clearTimeout(this.timer);
    this.saved.setActive(false);
    this.host.pane.removeEventListener("keydown", this.handleShortcut, true);
    registerPaneDraft(this.host.pane, null);
    this.unwatchPhase();
    clearTimeout(this.quietTimer);
    for (const image of this.images.values()) URL.revokeObjectURL(image.url);
    this.toggle.remove();
    this.view.remove();
  }
}
