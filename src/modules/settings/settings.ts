import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission } from "@tauri-apps/plugin-notification";
import { invoke, InvokeError } from "../../shared/tauri/invoke";
import { loadPreferences, savePreferences, type NotificationPreferences } from "./preferences";
import { deliverNotification, runNotificationCommand } from "./notifications";
import { settingsNumber, settingsRow, settingsSelect, settingsToggle } from "./controls";
import {
  FONT_OPTIONS,
  FONT_SIZE,
  fontStack,
  loadAppearance,
  normalizeAppearance,
  saveAppearance,
  type ConversationAppearance,
} from "./appearance-preferences";
import { EDITOR_OPTIONS, loadEditor, normalizeEditor, saveEditor } from "./editor-preferences";
import { loadSummariesEnabled, saveSummariesEnabled } from "./terminal-summary-preferences";
import { mountContextModeSection } from "./context-mode-section";
import { listen } from "@tauri-apps/api/event";
import {
  mountTelegramSection,
  type TelegramApi,
  type TelegramConfigView,
  type TelegramStatusView,
} from "./telegram-section";
import { mountUsageSection } from "./usage-section";
import { mountVoiceControlSection } from "./voice-control-section";
import "./settings.css";

interface SystemSound {
  name: string;
  path: string;
}

async function start(): Promise<void> {
  const host = document.querySelector<HTMLDivElement>("#settings")!;
  host.innerHTML = `<aside><h1>Settings</h1>
      <button type="button" class="settings-nav-item selected" data-section="app" aria-current="page"><span aria-hidden="true">⚙</span> App</button>
      <button type="button" class="settings-nav-item" data-section="usage" aria-current="false">Usage counters</button>
      <button type="button" class="settings-nav-item" data-section="context" aria-current="false"><span aria-hidden="true">◫</span> Context Mode</button>
      <button type="button" class="settings-nav-item" data-section="telegram" aria-current="false"><span aria-hidden="true">✈</span> Telegram</button>
      <button type="button" class="settings-nav-item" data-section="voice" aria-current="false"><span aria-hidden="true">🎤</span> Voice control</button>
    </aside>
    <main>
      <section class="settings-panel" data-panel="app"><h2>App</h2><div class="settings-group"></div><p class="settings-note">Agent alerts require CLI hooks. Permission and input alerts are available for Claude; completion alerts work with Claude, Codex, and Antigravity hooks. Restart agent sessions after enabling hooks.</p></section>
      <section class="settings-panel" data-panel="usage" hidden><h2>Usage counters</h2><div class="settings-group settings-group-usage"></div><p class="settings-note">Choose the CLI counters shown in the top toolbar. Changes apply immediately and are saved for next time. Turn them all off to hide every counter.</p></section>
      <section class="settings-panel" data-panel="context" hidden><h2>Context Mode</h2><div class="settings-group settings-group-context"></div><p class="settings-note">Switching a supported CLI on installs two hooks: one reroutes large shell output, the other tells the agent how to search it. Antigravity uses <code>~/.gemini/config/hooks.json</code>. They only act inside polakapi terminals and are removed when you switch the CLI off. Restart agent sessions that were already open.</p></section>
      <section class="settings-panel" data-panel="telegram" hidden><h2>Telegram</h2><div class="settings-group settings-group-telegram"></div><p class="settings-note">The bot runs inside polakapi and only answers while it is open. Each message starts the chosen CLI without a terminal, with polakapi's tools and none of the CLI's own shell or file tools. Turns are logged to <code>telegram-audit.jsonl</code> in polakapi's data folder.</p></section>
      <section class="settings-panel" data-panel="voice" hidden><h2>Voice control</h2><div class="settings-group settings-group-voice"></div><p class="settings-note">Voice control uses the whisper model, voice language, Piper voice and voice speed from the Telegram section, and needs ffmpeg (with ffplay for spoken answers). Headless turns use the agent tab's CLI when it is Claude Code or Codex, otherwise the Telegram bot's CLI, with polakapi's full set of tools.</p></section>
      <p class="settings-status" role="status"></p>
    </main>`;
  const group = host.querySelector<HTMLDivElement>(".settings-group")!;
  const status = host.querySelector<HTMLParagraphElement>(".settings-status")!;
  let p = await loadPreferences();
  let saving = Promise.resolve();
  function save(patch: Partial<NotificationPreferences>): void {
    p = { ...p, ...patch };
    const snapshot = { ...p };
    saving = saving.catch(() => {}).then(() => savePreferences(snapshot));
    void saving.then(
      () => {
        status.textContent = "";
      },
      () => {
        status.textContent = "Could not save settings. Try changing the setting again.";
      },
    );
  }
  function action(operation: () => Promise<unknown>): void {
    void operation().catch((error: unknown) => {
      const detail = error instanceof InvokeError ? error.cause : error;
      status.textContent = detail instanceof Error ? detail.message : String(detail);
    });
  }
  try {
    await mountUsageSection(
      host.querySelector<HTMLElement>(".settings-group-usage")!,
      (message) => {
        status.textContent = message;
      },
      () => {
        status.textContent = "";
      },
    );
  } catch {
    status.textContent = "Could not load usage counter settings. Reopen Settings to try again.";
  }
  const row = (title: string, description: string): HTMLDivElement =>
    settingsRow(group, title, description);
  const toggle = settingsToggle;
  function button(label: string, click: () => unknown): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", () => {
      b.disabled = true;
      action(async () => {
        try {
          await click();
        } finally {
          b.disabled = false;
        }
      });
    });
    return b;
  }
  host.querySelector(".settings-note")!.append(
    " ",
    button("Enable agent hooks", async () => {
      await invoke("prompt_install_hooks", { cli: "claude" });
      await invoke("prompt_install_hooks", { cli: "codex" });
      await invoke("prompt_install_hooks", { cli: "agy" });
      status.textContent =
        "Hooks enabled. Restart existing Claude, Codex, and Antigravity sessions to load them.";
    }),
  );
  row(
    "Agent Needs Permission",
    "Notify when an agent is waiting for your permission to run a tool.",
  ).append(toggle("Agent Needs Permission", p.permission, (permission) => save({ permission })));
  const finished = document.createElement("select");
  finished.setAttribute("aria-label", "Agent Finished");
  for (const [value, label] of [
    ["never", "Never"],
    ["immediately", "Immediately"],
    ["idle", "When idle"],
  ])
    finished.add(new Option(label, value));
  finished.value = p.finished;
  finished.addEventListener("change", () =>
    save({ finished: finished.value as NotificationPreferences["finished"] }),
  );
  row("Agent Finished", "When idle waits until all tracked agents have stopped working.").append(
    finished,
  );
  row(
    "Agent Waiting for Input",
    "Notify when an agent is idle and needs input. Suppressed while another tracked agent is working.",
  ).append(toggle("Agent Waiting for Input", p.waiting, (waiting) => save({ waiting })));
  const desktop = row(
    "Desktop Notifications",
    "Show notifications in your system notification center.",
  );
  const permission = document.createElement("span");
  permission.className = "permission-status";
  async function refreshPermission(): Promise<void> {
    const granted = await isPermissionGranted();
    permission.textContent = granted ? "Allowed" : "Not allowed";
    permission.classList.toggle("allowed", granted);
  }
  desktop.append(
    toggle("Desktop Notifications", p.desktop, (desktop) => save({ desktop })),
    permission,
    button("Open System Settings", () => invoke("notification_open_settings")),
    button("Send Test", async () => {
      await requestPermission();
      await refreshPermission();
      await deliverNotification(
        "polakapi",
        "Your agent notifications are ready.",
        {
          ...p,
          desktop: true,
        },
        "test",
      );
      status.textContent =
        "Test sent. Your system’s Focus and notification settings control banner visibility.";
    }),
  );
  window.addEventListener("focus", () => action(refreshPermission));
  action(refreshPermission);
  row("Play Sounds", "Play a sound when a notification arrives.").append(
    toggle("Play Sounds", p.soundEnabled, (soundEnabled) => {
      save({ soundEnabled });
      renderSound();
    }),
  );
  const soundControls = row(
    "Notification Sound",
    "Play a system sound or your own audio file when a notification arrives.",
  );
  const sound = document.createElement("select");
  sound.setAttribute("aria-label", "Notification Sound");
  sound.add(new Option("System Default", "default"));
  sound.add(new Option("None", "none"));
  const custom = document.createElement("option");
  custom.value = "custom";
  custom.textContent = "Custom File…";
  sound.append(custom);
  const filename = document.createElement("span");
  filename.className = "sound-filename";
  const sounds = await invoke<SystemSound[]>("notification_sounds");
  const systemGroup = document.createElement("optgroup");
  systemGroup.label = "System Sounds";
  for (const entry of sounds) systemGroup.append(new Option(entry.name, entry.path));
  sound.append(systemGroup);
  function renderSound(): void {
    const isCustom = !["none", "default", ...sounds.map((s) => s.path)].includes(p.sound);
    sound.value = isCustom ? "custom" : p.sound;
    filename.textContent = isCustom ? (p.sound.split(/[\\/]/).pop() ?? p.sound) : "";
    filename.title = isCustom ? p.sound : "";
    sound.disabled = !p.soundEnabled;
    preview.disabled = !p.soundEnabled || p.sound === "none";
    clear.disabled = p.sound === "default";
  }
  async function choose(): Promise<void> {
    const path = await open({
      multiple: false,
      directory: false,
      filters: [
        {
          name: "Audio",
          extensions: navigator.userAgent.includes("Windows")
            ? ["wav"]
            : ["aiff", "aif", "wav", "mp3", "ogg", "oga", "m4a", "caf"],
        },
      ],
    });
    if (typeof path === "string") save({ sound: path });
    renderSound();
  }
  sound.addEventListener("change", () => {
    if (sound.value === "custom")
      action(async () => {
        try {
          await choose();
        } finally {
          renderSound();
        }
      });
    else {
      save({ sound: sound.value });
      renderSound();
    }
  });
  const preview = document.createElement("button");
  preview.type = "button";
  let playing = false;
  function renderPreview(): void {
    preview.textContent = playing ? "⏹" : "▶";
    preview.setAttribute(
      "aria-label",
      playing ? "Stop notification sound" : "Preview notification sound",
    );
  }
  preview.addEventListener("click", () => {
    if (playing) {
      action(() => invoke("notification_stop_sound"));
      return;
    }
    playing = true;
    renderPreview();
    action(async () => {
      try {
        if (p.sound === "default")
          await deliverNotification("polakapi", "Notification sound preview", {
            ...p,
            desktop: true,
            command: "",
          });
        else await invoke("notification_play_sound", { path: p.sound });
      } finally {
        playing = false;
        renderPreview();
      }
    });
  });
  renderPreview();
  const clear = button("Clear", () => {
    save({ sound: "default" });
    renderSound();
  });
  soundControls.append(sound, preview, filename, button("Choose…", choose), clear);
  renderSound();

  const commandControls = row(
    "Notification Command",
    "Optionally run a shell command when an alert fires. Leave empty to disable.",
  );
  const command = document.createElement("input");
  command.type = "text";
  command.className = "notification-command";
  command.setAttribute("aria-label", "Notification Command");
  command.placeholder = navigator.userAgent.includes("Windows")
    ? 'Write-Output "done"'
    : navigator.userAgent.includes("Mac")
      ? 'say "done"'
      : 'echo "done"';
  command.maxLength = 4096;
  command.value = p.command;
  command.spellcheck = false;
  const commandTest = button("Test", async () => {
    command.disabled = true;
    try {
      await saving;
      await runNotificationCommand(
        command.value,
        "polakapi",
        "Your agent notifications are ready.",
        "test",
        false,
      );
      status.textContent = "Notification command completed successfully.";
    } finally {
      command.disabled = false;
    }
  });
  commandTest.setAttribute("aria-label", "Test notification command");
  commandTest.disabled = !command.value.trim();
  command.addEventListener("input", () => {
    commandTest.disabled = !command.value.trim();
  });
  command.addEventListener("change", () => save({ command: command.value }));
  const commandHelp = document.createElement("p");
  commandHelp.id = "notification-command-help";
  commandHelp.className = "notification-command-help";
  commandHelp.textContent =
    "Receives POLAKAPI_NOTIFICATION_TITLE, POLAKAPI_NOTIFICATION_BODY, and POLAKAPI_NOTIFICATION_EVENT. Commands run with your account’s access and stop after 10 seconds.";
  command.setAttribute("aria-describedby", commandHelp.id);
  commandControls.append(command, commandTest, commandHelp);

  try {
    const editor = await loadEditor();
    row(
      "Editor",
      "Used by Open in IDE and when opening files from terminal links. The command must be on your PATH.",
    ).append(
      settingsSelect("Editor", EDITOR_OPTIONS, editor, (value) =>
        action(async () => {
          await saveEditor(normalizeEditor(value));
          status.textContent = "";
        }),
      ),
    );
  } catch (error) {
    status.textContent = `Could not load editor settings: ${String(error)}`;
  }

  try {
    let appearance = await loadAppearance();
    const controls = row(
      "Conversation Font",
      "Typeface and text size of the chat view in agent tabs. Changes apply to open tabs right away.",
    );
    const preview = document.createElement("p");
    preview.className = "font-preview";
    preview.textContent = "Rows are only rebuilt when they change now — 120 fps, 0 dropped frames.";
    const customFont = document.createElement("input");
    customFont.type = "text";
    customFont.className = "font-custom";
    customFont.placeholder = "Font name, e.g. Inter";
    customFont.setAttribute("aria-label", "Installed font name");
    customFont.maxLength = 80;
    customFont.spellcheck = false;
    customFont.value = appearance.customFont;
    const render = () => {
      customFont.hidden = appearance.font !== "custom";
      preview.style.fontFamily = fontStack(appearance);
      preview.style.fontSize = appearance.size + "px";
    };
    const update = (patch: Partial<ConversationAppearance>) => {
      appearance = normalizeAppearance({ ...appearance, ...patch });
      render();
      action(async () => {
        await saveAppearance(appearance);
        status.textContent = "";
      });
    };
    const size = settingsNumber("Conversation font size", appearance.size, FONT_SIZE, (value) =>
      update({ size: value }),
    );
    const unit = document.createElement("span");
    unit.className = "font-size-unit";
    unit.textContent = "px";
    customFont.addEventListener("change", () => update({ customFont: customFont.value }));
    controls.append(
      settingsSelect("Conversation font", FONT_OPTIONS, appearance.font, (value) =>
        update({ font: value as ConversationAppearance["font"] }),
      ),
      customFont,
      size,
      unit,
      preview,
    );
    render();
  } catch (error) {
    status.textContent = `Could not load font settings: ${String(error)}`;
  }

  row(
    "Terminal Summaries",
    "Show what each open terminal is doing under its project in the sidebar. Claude Haiku writes the summary through your Claude Code login from the terminal's recent output; values that look like keys or passwords are masked first, but shell output is sent too.",
  ).append(
    toggle("Terminal Summaries", await loadSummariesEnabled(), (enabled) =>
      action(async () => {
        await saveSummariesEnabled(enabled);
        status.textContent = "";
      }),
    ),
  );

  wireSectionNav(host);
  // A store failure here must not take the whole settings window down with it.
  try {
    await mountContextModeSection({
      group: host.querySelector<HTMLDivElement>(".settings-group-context")!,
      onError: (message) => {
        status.textContent = message;
      },
      onSaved: () => {
        status.textContent = "";
      },
      syncHooks: () => invoke("ctx_sync_hooks"),
    });
  } catch (error) {
    status.textContent = `Could not load context mode settings: ${String(error)}`;
  }
  try {
    await mountTelegramSection({
      group: host.querySelector<HTMLDivElement>(".settings-group-telegram")!,
      api: telegramApi,
      onError: (message) => {
        status.textContent = message;
      },
      onMessage: (message) => {
        status.textContent = message;
      },
    });
  } catch (error) {
    status.textContent = `Could not load Telegram settings: ${String(error)}`;
  }
  try {
    await mountVoiceControlSection({
      group: host.querySelector<HTMLDivElement>(".settings-group-voice")!,
      api: telegramApi,
      check: () => call<string>("voice_control_check"),
      onError: (message) => {
        status.textContent = message;
      },
      onMessage: (message) => {
        status.textContent = message;
      },
    });
  } catch (error) {
    status.textContent = `Could not load voice control settings: ${String(error)}`;
  }
}

/** Rejects with the command's own message rather than the invoke wrapper's. */
function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args, { toastOnError: false }).catch((error: unknown) => {
    const cause = error instanceof InvokeError ? error.cause : error;
    return Promise.reject(new Error(typeof cause === "string" ? cause : String(cause)));
  });
}

const telegramApi: TelegramApi = {
  getConfig: () => call<TelegramConfigView>("telegram_config_get"),
  setConfig: (patch) => call<TelegramConfigView>("telegram_config_set", { patch }),
  getStatus: () => call<TelegramStatusView>("telegram_status"),
  test: (token) => call<string>("telegram_test", { token: token ?? null }),
  checkVoice: () => call<string>("telegram_voice_check"),
  watchStatus: (onChange) =>
    listen<TelegramStatusView>("telegram-status", (event) => onChange(event.payload)),
  watchConfig: (onChange) =>
    listen<TelegramConfigView>("telegram-config", (event) => onChange(event.payload)),
};

function wireSectionNav(host: HTMLElement): void {
  const panels = [...host.querySelectorAll<HTMLElement>(".settings-panel")];
  const items = [...host.querySelectorAll<HTMLButtonElement>(".settings-nav-item")];
  for (const item of items) {
    item.addEventListener("click", () => {
      for (const nav of items) {
        const active = nav === item;
        nav.classList.toggle("selected", active);
        nav.setAttribute("aria-current", active ? "page" : "false");
      }
      for (const panel of panels) panel.hidden = panel.dataset.panel !== item.dataset.section;
    });
  }
}

void start().catch((error: unknown) => {
  const status = document.querySelector(".settings-status");
  if (status) status.textContent = `Could not load settings: ${String(error)}`;
});
