import { ConversationPermission } from "./conversation-permission";
import { invoke } from "../../shared/tauri/invoke";
import { ConversationTimeline } from "./conversation-timeline";
import {
  codexTitleSettings,
  ConversationSettingsBar,
  type ConversationSettings,
} from "./conversation-settings";
import { activityElement } from "./conversation-activity";
import { ConversationFileLinks } from "./conversation-file-links";
import { linkify } from "./conversation-links";
import { ConversationHistory, withLiveTurns } from "./conversation-history";
import type { Terminal } from "@xterm/xterm";
import { cliLogo } from "../../shared/cli-logos";
import { isMacPlatform } from "../../shared/keyboard/shortcuts";
import { showToast } from "../../shared/ui/toast";
import {
  conversationInput,
  ConversationViewport,
  readConversation,
  type ConversationAgent,
  type ConversationTurn,
} from "./conversation-screen";
import {
  imageButton,
  renderConversationText,
  updateConversationMessage,
  type ConversationImage,
} from "./conversation-content";
import {
  extractPastedImage,
  formatImagePathForShell,
  savePastedImage,
} from "./terminal-image-paste";
import "./pane-conversation.css";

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
  private defaults: ConversationSettings = {};
  private defaultsRequested = false;
  private readonly settings = new ConversationSettingsBar();
  private readonly input: HTMLTextAreaElement;
  private readonly submit: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly attachments: HTMLElement;
  private readonly dialog: HTMLDialogElement;
  private readonly mac = isMacPlatform();
  private readonly saved: ConversationHistory;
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
    const name = host.agent === "claude" ? "Claude" : "Codex";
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
            <button type="button" class="conversation-add" aria-label="Attach image" title="Attach image">+</button>
            <span class="conversation-agent"></span>
            <button type="button" class="conversation-send" aria-label="Send message" title="Send message (Enter)">↑</button>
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
    this.view.querySelector(".conversation-compose")!.after(this.settings.el);
    this.attachments = this.view.querySelector(".conversation-attachments")!;
    this.input = this.view.querySelector("textarea")!;
    this.submit = this.view.querySelector(".conversation-send")!;
    this.status = this.view.querySelector(".conversation-status")!;
    this.dialog = this.view.querySelector("dialog")!;
    this.dialog.querySelector("button")!.onclick = () => this.dialog.close();
    this.dialog.onclick = (e) => {
      if (e.target === this.dialog) this.dialog.close();
    };
    this.view.querySelector(".conversation-agent")!.textContent = name;
    this.toggle.type = "button";
    this.toggle.className = "conversation-toggle";
    this.toggle.title = "Switch conversation view (" + (this.mac ? "⌘E" : "Ctrl+Shift+E") + ")";
    this.toggle.setAttribute("aria-keyshortcuts", this.mac ? "Meta+E" : "Control+Shift+E");
    this.toggle.onclick = () => this.flip();
    host.menu.before(this.toggle);
    host.body.after(this.view);
    host.pane.addEventListener("keydown", this.handleShortcut, true);
    const picker = this.view.querySelector<HTMLInputElement>('input[type="file"]')!;
    this.view.querySelector<HTMLButtonElement>(".conversation-add")!.onclick = () => picker.click();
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
    this.input.oninput = () => this.updateDraft();
    this.input.onkeydown = (event) => {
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
    this.saved.setActive(visible);
    if (visible) {
      this.refresh();
      this.updateDraft();
    } else if (this.dialog.open) this.dialog.close();
  }

  focus(): void {
    this.input.focus({ preventScroll: true });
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
    const screen = readConversation(this.host.term, this.host.agent, this.viewport);
    const { input } = screen;
    if (input !== "unavailable") this.live = screen.turns;
    if (!this.visible) return;
    const turns = withLiveTurns(this.saved.turns, this.live, this.host.agent === "claude");
    this.ready = input === "ready";
    this.permission.update(screen.permission);
    this.nativePreview.hidden = !screen.nativeScreen;
    if (this.nativePreview.textContent !== (screen.nativeScreen ?? ""))
      updateConversationMessage(
        this.nativePreview,
        linkify(screen.nativeScreen ?? "", undefined, "block"),
      );
    this.input.disabled = !!screen.permission;
    this.status.textContent = screen.permission
      ? ""
      : this.ready
        ? screen.working
          ? "Working…"
          : ""
        : input === "terminal-draft"
          ? "Finish the draft in Terminal to send a new message here."
          : "Open Terminal to continue when the agent needs input.";
    this.updateSend();
    const follow =
      this.history.scrollHeight - this.history.scrollTop - this.history.clientHeight < 64;
    if (!this.defaultsRequested) {
      this.defaultsRequested = true;
      void invoke<ConversationSettings>(
        "agent_conversation_defaults",
        { ptyId: this.host.ptyId },
        { toastOnError: false },
      )
        .then((values) => {
          this.defaults = values ?? {};
          this.changed();
        })
        .catch(() => {
          /* Live session settings remain available. */
        });
    }
    const native =
      this.host.agent === "codex"
        ? codexTitleSettings(this.host.codexTitle?.() ?? null).settings
        : {};
    const active = { ...screen.banner, ...this.saved.settings, ...native, ...screen.footer };
    if (
      active.effort === "default" &&
      this.defaults.model?.toLowerCase() === active.model?.toLowerCase() &&
      this.defaults.effort
    )
      delete active.effort;
    this.settings.update(active, this.defaults);
    const changed = this.timeline.update(turns, !!screen.working, this.saved.sessionKey);
    this.greeting.hidden = !!turns.length;
    if (follow && changed) this.history.scrollTop = this.history.scrollHeight;
  }

  private renderTurn(
    turn: ConversationTurn,
    message = document.createElement("article"),
  ): HTMLElement {
    message.className = "conversation-message conversation-" + turn.role;
    if (turn.role === "user" || turn.role === "assistant") {
      message.setAttribute("aria-label", turn.role === "user" ? "You" : this.host.agent);
      updateConversationMessage(
        message,
        renderConversationText(turn.text, turn.role === "assistant", this.files),
      );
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
      this.draftImages = this.draftImages.filter((image) => !images.includes(image));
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
      const image = { path, name: file.name || "Pasted image", url: URL.createObjectURL(file) };
      this.images.set(path, image);
      this.draftImages.push(image);
      this.renderAttachments();
    } catch (error) {
      console.error("Could not attach conversation image", error);
    } finally {
      this.pendingImages--;
      this.updateSend();
    }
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
    for (const image of this.images.values()) URL.revokeObjectURL(image.url);
    this.toggle.remove();
    this.view.remove();
  }
}
