import { setCliLabel } from "../../shared/cli-logos";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { resolveProfile } from "./cli-registry";
import { ptyAttach, ptySpawn, ptyWrite, ptyResize, ptyKill } from "./pty-client";
import { terminalTheme } from "./terminal-theme";
import { attachTerminalClipboard, attachTerminalCopyPasteKeys } from "./terminal-clipboard";
import { attachTerminalImagePaste } from "./terminal-image-paste";
import { attachTerminalKeybindings } from "./terminal-keybindings";
import { PaneConversation } from "./pane-conversation";
import { TerminalSearch } from "./terminal-search";
import {
  classifyLinkText,
  createPathLinkProvider,
  isPrimaryClick,
  openLinkFromText,
} from "./terminal-links";
import { openPaneMenu, openCliRespawnMenu } from "./terminal-pane-menu";
import {
  attachCommandDoneCapture,
  attachShellCommandCapture,
  attachCommandOutputEndCapture,
} from "./terminal-shell-integration";
import { TerminalCommandOutput } from "./terminal-command-output";
import { TerminalBlockActions } from "./terminal-block-actions";
import type {
  CliRespawnCallbacks,
  DockMenuCallbacks,
  ShellCommandCallbacks,
  StartupCmdEditCallbacks,
  SuspendCallbacks,
} from "./terminal-pane-types";
import { type PaneCreateOptions, type PaneSnapshot } from "./types";

export type { StartupCmdEditCallbacks };

// Serializing the whole scrollback is by far the costliest thing a pane does
// with its output, so a checkpoint waits for the output to pause; only a
// stream that never pauses is checkpointed while it runs.
const CHECKPOINT_AFTER_CHARS = 65_536;
const CHECKPOINT_IDLE_MS = 500;
const REPLAY_MAX_CHARS = 1_048_576;

export class TerminalPane {
  ptyId = "";
  /**
   * Becomes true after the first chunk of PTY output is written into the
   * terminal. Used as a "has the process produced anything?" heuristic — e.g.
   * to skip the respawn confirmation for empty panes.
   */
  hasOutput = false;
  lastActivityAt = Date.now();
  readonly el: HTMLElement;
  readonly headerEl: HTMLElement;
  readonly bodyEl: HTMLElement;
  readonly titleEl: HTMLElement;
  readonly badgeEl: HTMLButtonElement;
  readonly closeBtn: HTMLButtonElement;
  readonly menuBtn: HTMLButtonElement;
  private term: Terminal;
  private conversation?: PaneConversation;
  private cliId?: string;
  private codexTitle: string | null = null;
  private commandOutput: TerminalCommandOutput | null = null;
  private blockActions: TerminalBlockActions | null = null;
  private commandsDone = 0;
  private readonly doneListeners = new Set<(exitCode: number) => void>();
  private fitAddon: FitAddon;
  private readonly serializer = new SerializeAddon();
  /** Where the output written so far ends in the PTY's stream. */
  private outputOffset = 0;
  private checkpointScreen = "";
  private replay: string[] = [];
  private replayLength = 0;
  private lastParsedAt = 0;
  private checkpointTimer: ReturnType<typeof setTimeout> | null = null;
  /** Output that arrived while an adopted pane was still catching up. */
  private pendingOutput: Array<{ data: string; offset?: number }> | null = null;
  private readonly disposables: Array<{ dispose(): void }> = [];
  private startupCmdCallbacks: StartupCmdEditCallbacks | null = null;
  private cliRespawnCallbacks: CliRespawnCallbacks | null = null;
  private dockMenuCallbacks: DockMenuCallbacks | null = null;
  private suspendCallbacks: SuspendCallbacks | null = null;
  private shellCommandCallbacks: ShellCommandCallbacks | null = null;
  private spawnFailed = false;
  private suspended = false;
  private exited = false;
  private pendingExit = false;

  constructor() {
    this.el = document.createElement("div");
    this.el.className = "pane";
    this.el.style.flex = "1 1 0";

    this.headerEl = document.createElement("div");
    this.headerEl.className = "pane-header";
    this.badgeEl = document.createElement("button");
    this.badgeEl.type = "button";
    this.badgeEl.className = "pane-badge pane-badge--shell";
    this.badgeEl.title = "Respawn with…";
    this.badgeEl.textContent = "Shell";
    this.titleEl = document.createElement("div");
    this.titleEl.className = "title";
    this.titleEl.textContent = "shell";
    this.menuBtn = document.createElement("button");
    this.menuBtn.type = "button";
    this.menuBtn.className = "pane-menu-btn";
    this.menuBtn.textContent = "⋮";
    this.menuBtn.title = "Pane menu";
    this.closeBtn = document.createElement("button");
    this.closeBtn.textContent = "×";
    this.closeBtn.title = "Close terminal";
    this.headerEl.append(this.badgeEl, this.titleEl, this.menuBtn, this.closeBtn);
    this.menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openPaneMenu();
    });
    this.badgeEl.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openCliMenu();
    });

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "pane-body";
    this.el.append(this.headerEl, this.bodyEl);

    this.term = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      theme: terminalTheme,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      // OSC 8 hyperlinks (claude & friends emit them). Without a handler
      // xterm ignores clicks entirely; window.open is a no-op in the Tauri
      // webview, so activation must route through the Rust openers.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, text) => {
          if (!isPrimaryClick(event)) return;
          event.preventDefault();
          openLinkFromText(text);
        },
      },
    });
    this.disposables.push(new TerminalSearch(this.term, this.el, this.bodyEl));
    this.fitAddon = new FitAddon();
    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(this.serializer);
    // Plain-text URL detection; same Rust-routed activation as above.
    this.term.loadAddon(
      new WebLinksAddon((event, uri) => {
        if (!isPrimaryClick(event)) return;
        event.preventDefault();
        openLinkFromText(uri);
      }),
    );
  }

  async attach(host: HTMLElement, opts?: PaneCreateOptions): Promise<void> {
    host.append(this.el);
    this.term.open(this.bodyEl);
    const profile = resolveProfile(opts?.cliId);
    if (profile.command === "codex") {
      this.codexTitle = opts?.snapshot?.codexTitle ?? null;
      this.disposables.push(
        this.term.onTitleChange((title) => {
          this.codexTitle = title;
        }),
      );
    }
    this.commandOutput = new TerminalCommandOutput(this.term);
    this.disposables.push(this.commandOutput);
    this.blockActions = new TerminalBlockActions(this.term, this.bodyEl, this.commandOutput);
    this.disposables.push(this.blockActions);
    this.disposables.push(
      attachCommandOutputEndCapture(
        this.term,
        () => this.ptyId,
        () => this.commandOutput?.finish(),
      ),
    );
    // Absolute paths in output become clickable (file → editor, dir → file
    // manager). classifyLinkText re-validates before invoking Rust.
    this.disposables.push(
      this.term.registerLinkProvider(
        createPathLinkProvider(this.term, (path) => {
          if (classifyLinkText(path)) openLinkFromText(path);
        }),
      ),
    );
    this.disposables.push(
      attachShellCommandCapture(
        this.term,
        () => this.ptyId,
        ({ command, isAlias }) => {
          this.commandOutput?.start(command);
          this.shellCommandCallbacks?.onCommand(command, isAlias);
        },
      ),
    );
    this.disposables.push(
      attachCommandDoneCapture(
        this.term,
        () => this.ptyId,
        (exitCode) => {
          this.commandOutput?.prompt();
          this.commandsDone += 1;
          for (const listener of [...this.doneListeners]) listener(exitCode);
        },
      ),
    );
    this.disposables.push(attachTerminalClipboard(this.term));
    this.disposables.push(attachTerminalImagePaste(this.term));
    attachTerminalCopyPasteKeys(this.term, {
      onCopyCommand: () => this.blockActions?.copyCommand(),
      onCopyOutput: () => this.blockActions?.copyOutput(),
    });
    this.disposables.push(
      attachTerminalKeybindings(this.term, (data) => {
        if (this.spawnFailed || this.exited || !this.ptyId) return;
        void ptyWrite(this.ptyId, data);
      }),
    );
    this.safeFit();
    this.updateCliBadge(opts?.cliId);

    if (opts?.existingPtyId) {
      this.ptyId = opts.existingPtyId;
      await this.catchUp(opts.snapshot);
    } else {
      this.ptyId = await ptySpawn({
        cols: this.term.cols ?? 80,
        rows: this.term.rows ?? 24,
        command: opts?.command,
        args: opts?.args,
        cwd: opts?.cwd,
        codeMode: !!profile.codeModeFor,
      });
    }

    this.titleEl.textContent = opts?.command
      ? `${opts.command} · ${this.ptyId.slice(0, 6)}`
      : `shell · ${this.ptyId.slice(0, 6)}`;

    this.lastActivityAt = Date.now();
    this.disposables.push(
      this.term.onData((data) => {
        if (this.spawnFailed || this.exited) return;
        this.lastActivityAt = Date.now();
        void ptyWrite(this.ptyId, data);
      }),
      this.term.onResize(({ cols, rows }) => {
        if (this.spawnFailed || this.exited || !this.ptyId) return;
        void ptyResize(this.ptyId, cols, rows);
      }),
    );
  }

  /**
   * Takes over a PTY another window rendered: its serialized screen keeps every
   * color and mode, and only the output after it is replayed. Replaying the raw
   * stream alone would start in the middle of a TUI redraw.
   */
  private async catchUp(snapshot?: PaneSnapshot): Promise<void> {
    this.pendingOutput = [];
    try {
      if (snapshot) {
        this.term.resize(snapshot.cols, snapshot.rows);
        this.term.write(snapshot.screen);
        this.checkpointScreen = snapshot.screen;
        if (snapshot.replay) this.writeToTerminal(snapshot.replay);
        this.outputOffset = snapshot.offset;
        this.exited = snapshot.exited ?? false;
        this.hasOutput = snapshot.screen.length > 0 || (snapshot.replay?.length ?? 0) > 0;
      }
      if (!this.exited) {
        const { data, offset } = await ptyAttach(this.ptyId, snapshot?.offset);
        const pending = this.pendingOutput;
        this.pendingOutput = null;
        this.write(data, offset);
        this.pendingOutput = pending;
      }
    } catch (error) {
      if (!this.exited) throw error;
    } finally {
      const pending = this.pendingOutput;
      this.pendingOutput = null;
      for (const chunk of pending ?? []) this.write(chunk.data, chunk.offset);
      if (this.pendingExit) {
        this.pendingExit = false;
        this.writeExitMarker();
      }
    }
    this.safeFit();
    if (!this.exited) void ptyResize(this.ptyId, this.term.cols, this.term.rows);
  }

  /** How many prompts the shell integration has reported; 0 without it. */
  get finishedCommands(): number {
    return this.commandsDone;
  }

  /** Calls `listener` with the exit code each time a command finishes. */
  onCommandDone(listener: (exitCode: number) => void): () => void {
    this.doneListeners.add(listener);
    return () => this.doneListeners.delete(listener);
  }

  settle(): Promise<void> {
    return new Promise((resolve) => this.term.write("", resolve));
  }

  /** Absolute buffer row the cursor is on, scrollback included. */
  cursorRow(): number {
    const buffer = this.term.buffer.active;
    return buffer.baseY + buffer.cursorY;
  }

  /** Plain text from buffer row `row` to the end, trailing blank rows dropped. */
  readFrom(row: number): string {
    const buffer = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = Math.max(0, row); i < buffer.length; i += 1) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    return lines.join("\n");
  }

  /**
   * Plain-text view of the last `maxLines` rows the terminal currently holds,
   * scrollback included, with trailing blank rows dropped. Used by the
   * operator agent to read what a pane shows without the escape sequences
   * `snapshot()` keeps for faithful re-rendering.
   */
  readScreen(maxLines = 80): string {
    const buffer = this.term.buffer.active;
    const lines: string[] = [];
    // Trailing blank rows can only fill the viewport, so rows above the last
    // `maxLines + rows` never reach the result; skipping them keeps this cheap
    // on a long scrollback.
    const start = Math.max(0, buffer.length - maxLines - this.term.rows);
    for (let i = start; i < buffer.length; i += 1) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    return lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
  }

  /** What this pane shows, for another window to take it over. */
  snapshot(): Promise<PaneSnapshot | null> {
    if (!this.ptyId || this.spawnFailed || this.suspended) return Promise.resolve(null);
    const offset = this.outputOffset;
    const exited = this.exited;
    // Serialized in the write callback, before anything queued later is parsed.
    return new Promise((resolve) => {
      this.term.write("", () => {
        this.checkpoint();
        resolve({
          screen: this.checkpointScreen,
          ...(this.codexTitle ? { codexTitle: this.codexTitle } : {}),
          ...(this.replay.length > 0 ? { replay: this.replay.join("") } : {}),
          ...(exited ? { exited: true } : {}),
          offset,
          cols: this.term.cols,
          rows: this.term.rows,
        });
      });
    });
  }

  write(data: string, offset?: number): void {
    if (this.pendingOutput) {
      this.pendingOutput.push({ data, offset });
      return;
    }
    if (offset !== undefined) {
      if (offset <= this.outputOffset) return;
      const bytes = new TextEncoder().encode(data);
      const overlap = this.outputOffset - (offset - bytes.length);
      if (overlap > 0) data = new TextDecoder().decode(bytes.subarray(overlap));
      this.outputOffset = offset;
    }
    if (data.length > 0) {
      this.hasOutput = true;
      this.lastActivityAt = Date.now();
    }
    this.writeToTerminal(data);
  }

  private writeToTerminal(data: string): void {
    this.term.write(data, () => {
      this.conversation?.outputChanged();
      this.replay.push(data);
      this.replayLength += data.length;
      if (this.replayLength >= REPLAY_MAX_CHARS) this.checkpoint();
      else if (this.replayLength >= CHECKPOINT_AFTER_CHARS) this.checkpointWhenIdle();
    });
  }

  private checkpointWhenIdle(): void {
    this.lastParsedAt = Date.now();
    if (this.checkpointTimer !== null) return;
    const check = (): void => {
      const wait = this.lastParsedAt + CHECKPOINT_IDLE_MS - Date.now();
      if (wait > 0) {
        this.checkpointTimer = setTimeout(check, wait);
        return;
      }
      this.checkpointTimer = null;
      if (this.replayLength >= CHECKPOINT_AFTER_CHARS) this.checkpoint();
    };
    this.checkpointTimer = setTimeout(check, CHECKPOINT_IDLE_MS);
  }

  private checkpoint(): void {
    // SerializeAddon cannot preserve the parser or an incomplete surrogate.
    // Keep the original stream until xterm confirms a complete parsing boundary.
    const input = (
      this.term as unknown as {
        _core?: {
          _inputHandler?: {
            _parser: { currentState: number };
            _stringDecoder: { _interim: number };
          };
        };
      }
    )._core?._inputHandler;
    if (!input || input._parser.currentState !== 0 || input._stringDecoder._interim !== 0) return;
    this.checkpointScreen = this.serializer.serialize();
    this.replay = [];
    this.replayLength = 0;
  }

  markExited(): void {
    if (this.suspended || this.exited) return;
    this.exited = true;
    this.setConversationAvailable(false);
    if (this.pendingOutput) {
      this.pendingExit = true;
      return;
    }
    this.writeExitMarker();
  }

  private writeExitMarker(): void {
    // Capture after queued PTY output, before the synthetic marker is parsed.
    this.term.write("", () => this.commandOutput?.finish());
    this.writeToTerminal("\r\n\x1b[90m[process exited]\x1b[0m\r\n");
  }

  get isExited(): boolean {
    return this.exited;
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  markSuspended(): void {
    if (this.suspended) return;
    this.suspended = true;
    this.setConversationAvailable(false);
    this.el.classList.add("pane--suspended");
    const overlay = document.createElement("button");
    overlay.type = "button";
    overlay.className = "pane-suspended-overlay";
    overlay.textContent = "⏸ Suspended — click to resume";
    overlay.addEventListener("click", (e) => {
      e.stopPropagation();
      this.suspendCallbacks?.onResumeRequest();
    });
    this.bodyEl.append(overlay);
  }

  attachPlaceholder(host: HTMLElement, opts?: Pick<PaneCreateOptions, "cliId" | "command">): void {
    host.append(this.el);
    this.term.open(this.bodyEl);
    this.commandOutput = new TerminalCommandOutput(this.term);
    this.disposables.push(this.commandOutput);
    this.blockActions = new TerminalBlockActions(this.term, this.bodyEl, this.commandOutput);
    this.disposables.push(this.blockActions);
    this.safeFit();
    this.updateCliBadge(opts?.cliId);
    this.titleEl.textContent = opts?.command ? `${opts.command} · suspended` : "shell · suspended";
    this.markSuspended();
  }

  /**
   * Renders an inline error in the pane body when the Rust spawn rejects the
   * command (e.g. binary not on PATH, basename not in allowlist). The pane is
   * kept mounted so the user sees the failure and can dismiss with the close
   * button. Subsequent write/resize calls become no-ops.
   */
  markSpawnFailed(command: string, reason: string): void {
    this.spawnFailed = true;
    const display = command.length > 0 ? command : "shell";
    this.term.write(`\r\n\x1b[91mFailed to spawn '${display}': ${reason}\x1b[0m\r\n`);
  }

  private updateCliBadge(cliId: string | undefined): void {
    const profile = resolveProfile(cliId);
    this.cliId = profile.codeModeFor ?? profile.id;
    this.badgeEl.className = `pane-badge pane-badge--${this.cliId}`;
    setCliLabel(this.badgeEl, this.cliId, profile.label);
  }

  fit(): void {
    if (this.el.classList.contains("is-tab-hidden")) return;
    this.safeFit();
    if (!this.ptyId || this.exited) return;
    void ptyResize(this.ptyId, this.term.cols, this.term.rows);
  }

  setConversationAvailable(active: boolean): void {
    const available =
      active && !!this.ptyId && !this.spawnFailed && !this.exited && !this.suspended;
    if (
      available &&
      !this.conversation &&
      (this.cliId === "codex" || this.cliId === "claude" || this.cliId === "agy")
    ) {
      this.conversation = new PaneConversation({
        ptyId: this.ptyId,
        pane: this.el,
        body: this.bodyEl,
        menu: this.menuBtn,
        term: this.term,
        agent: this.cliId,
        codexTitle: () => this.codexTitle,
        write: (data) => {
          this.lastActivityAt = Date.now();
          return ptyWrite(this.ptyId, data);
        },
      });
      this.disposables.push(this.conversation);
    }
    this.conversation?.setAvailable(available);
  }

  handleConversationShortcut(event: KeyboardEvent): void {
    this.conversation?.handleShortcut(event);
  }

  focus(): void {
    if (this.conversation?.visible) this.conversation.focus();
    else this.term.focus();
  }

  /**
   * F5: thin wrapper around xterm's `onBell`. Returns the IDisposable directly
   * so the notification module can tear it down without holding a reference to
   * the underlying Terminal instance. Also tracked here in `disposables` so a
   * pane.dispose() always cleans up even if the caller forgets to dispose.
   */
  onBell(callback: () => void): { dispose(): void } {
    const xtermDisposable = this.term.onBell(callback);
    const wrapper = {
      dispose: (): void => {
        xtermDisposable.dispose();
        const idx = this.disposables.indexOf(wrapper);
        if (idx >= 0) this.disposables.splice(idx, 1);
      },
    };
    this.disposables.push(wrapper);
    return wrapper;
  }

  /**
   * Wires the callbacks that drive the "Edit startup command" menu item.
   * Called by TerminalManager once the spec for this pane is known. Without
   * callbacks the menu still opens but the item is hidden.
   */
  setStartupCmdCallbacks(callbacks: StartupCmdEditCallbacks | null): void {
    this.startupCmdCallbacks = callbacks;
  }

  setCliRespawnCallbacks(callbacks: CliRespawnCallbacks | null): void {
    this.cliRespawnCallbacks = callbacks;
  }

  setDockMenuCallbacks(callbacks: DockMenuCallbacks | null): void {
    this.dockMenuCallbacks = callbacks;
  }

  setSuspendCallbacks(callbacks: SuspendCallbacks | null): void {
    this.suspendCallbacks = callbacks;
  }

  setShellCommandCallbacks(callbacks: ShellCommandCallbacks | null): void {
    this.shellCommandCallbacks = callbacks;
  }

  private openPaneMenu(): void {
    const callbacks = this.startupCmdCallbacks;
    if (!callbacks) return;
    openPaneMenu({
      trigger: this.menuBtn,
      getStartupCmd: () => callbacks.getStartupCmd(),
      onChangeStartupCmd: (next) => callbacks.onChange(next),
      canDock: () => this.dockMenuCallbacks?.canDock() ?? false,
      onDockAtEdge: (position) => this.dockMenuCallbacks?.onDockAtEdge(position),
      suspend: this.suspendCallbacks,
    });
  }

  private openCliMenu(): void {
    const callbacks = this.cliRespawnCallbacks;
    if (!callbacks) return;
    openCliRespawnMenu({
      trigger: this.badgeEl,
      getCurrentCliId: () => callbacks.getCurrentCliId(),
      onSelect: (cliId) => callbacks.onRespawnRequest(cliId),
    });
  }

  private safeFit(): void {
    try {
      this.fitAddon.fit();
    } catch {
      // Pane may be detached; layout will refit later.
    }
  }

  /** `keepPty` releases the rendering only; the process goes on for another window. */
  async dispose(opts?: { keepPty?: boolean }): Promise<void> {
    if (this.checkpointTimer !== null) clearTimeout(this.checkpointTimer);
    this.checkpointTimer = null;
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
    this.term.dispose();
    this.el.remove();
    if (!this.ptyId) return;
    const ptyId = this.ptyId;
    this.ptyId = "";
    if (opts?.keepPty) return;
    try {
      await ptyKill(ptyId);
    } catch {
      // Already gone.
    }
  }
}
