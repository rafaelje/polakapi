import { setCliLabel } from "../shared/cli-logos";
import { ALL_PROFILES, resolveProfile } from "../modules/terminal/cli-registry";
import {
  createProjectEmptyState,
  type EmptyStateHandle,
} from "../modules/workspaces/panel/workspaces-empty-state";
import type { Project, TerminalView } from "../modules/workspaces/state/types";
import {
  openProjectToolbarMenu,
  type ProjectToolbarMenuHandle,
  type ProjectToolbarMenuItem,
} from "./project-toolbar-menu";

export interface ProjectPaneCallbacks {
  onAddTerminal(this: void): void;
  onOpenLayoutsMenu(this: void, anchor: HTMLElement): void;
  onSuspendAll(this: void): void;
  onResumeAll(this: void): void;
  onOpenInWindow(this: void): void;
  onBringBack(this: void): void;
  onRunInAll(this: void): void;
  onCloseAll(this: void): void;
  onReloadAll(this: void): void;
  onClearContextData(this: void): void;
  onRevealFolder(this: void, path: string): void;
  onOpenInEditor(this: void, path: string): void;
  onOpenInShell(this: void, path: string): void;
  onSetActiveCli(this: void, cliId: string): void;
  onSetTerminalView(this: void, view: TerminalView): void;
}

export interface ProjectPaneOptions {
  host: HTMLElement;
  gridEl: HTMLDivElement;
  callbacks: ProjectPaneCallbacks;
}

export interface ProjectPaneHandle {
  setActiveProject(project: Project | null): void;
  setActiveCli(cliId: string): void;
  /** Reflects the active project's Grid | Tabs choice in the toolbar. */
  setTerminalView(view: TerminalView): void;
  setSuspendResumeCounts(liveCount: number, suspendedCount: number): void;
  /** The grid lives in the project's own window; only "bring back" applies here. */
  setDetached(detached: boolean): void;
  dispose(): void;
}

function profileLabel(cliId: string): string {
  const profile = resolveProfile(cliId);
  return profile.kind === "shell" ? "Local terminal" : profile.label;
}

const VIEW_ICONS: Record<TerminalView, string> = {
  grid: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1.75" y="2.25" width="5.5" height="11.5" rx="1.3"/><rect x="8.75" y="2.25" width="5.5" height="5" rx="1.3"/><rect x="8.75" y="8.75" width="5.5" height="5" rx="1.3"/></svg>',
  tabs: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.3"/><path d="M1.75 6.25h12.5M6.25 2.25v4M10.25 2.25v4"/></svg>',
};

function createViewToggle(onSelect: (view: TerminalView) => void): {
  element: HTMLDivElement;
  buttons: Map<TerminalView, HTMLButtonElement>;
} {
  const element = document.createElement("div");
  element.className = "project-toolbar-view";
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", "Terminal layout");
  const buttons = new Map<TerminalView, HTMLButtonElement>();
  for (const [view, label, title] of [
    ["grid", "Grid", "Show terminals side by side"],
    ["tabs", "Tabs", "Show one terminal per tab"],
  ] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "project-toolbar-view-option";
    button.dataset.view = view;
    button.title = title;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(view === "grid"));
    button.innerHTML = VIEW_ICONS[view];
    const text = document.createElement("span");
    text.textContent = label;
    button.append(text);
    button.addEventListener("click", () => onSelect(view));
    buttons.set(view, button);
    element.append(button);
  }
  return { element, buttons };
}

function createButton(className: string, label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  return button;
}

export function mountProjectPane(opts: ProjectPaneOptions): ProjectPaneHandle {
  const { host, gridEl, callbacks } = opts;
  const originalParent = gridEl.parentElement;
  const originalNext = gridEl.nextSibling;

  host.classList.add("project-pane");

  const subToolbar = document.createElement("div");
  subToolbar.className = "project-pane-toolbar";

  const splitControl = document.createElement("div");
  splitControl.className = "project-toolbar-split pane-badge--shell";
  splitControl.setAttribute("role", "group");
  splitControl.setAttribute("aria-label", "Start terminal");

  const startBtn = createButton("project-toolbar-start", "Start Local terminal");
  startBtn.id = "add-pane";

  const profileBtn = createButton("project-toolbar-profile", "▾");
  profileBtn.id = "terminal-profile-menu";
  profileBtn.title = "Choose terminal type";
  profileBtn.setAttribute("aria-label", "Choose terminal type");
  profileBtn.setAttribute("aria-haspopup", "menu");
  profileBtn.setAttribute("aria-expanded", "false");
  splitControl.append(startBtn, profileBtn);

  const spacer = document.createElement("span");
  spacer.className = "project-toolbar-spacer";

  const status = document.createElement("span");
  status.className = "project-toolbar-status is-idle";
  status.setAttribute("aria-live", "polite");
  status.textContent = "No terminals";

  const suspendBtn = createButton("project-toolbar-process", "⏸ Suspend all");
  suspendBtn.id = "suspend-all";
  suspendBtn.title = "Free RAM while keeping panes available to resume";

  const resumeBtn = createButton("project-toolbar-process hidden", "▶ Resume all");
  resumeBtn.id = "resume-all";
  resumeBtn.title = "Resume every suspended terminal";

  const actionsBtn = createButton("project-toolbar-actions", "•••");
  actionsBtn.id = "project-actions-menu";
  actionsBtn.title = "Project actions";
  actionsBtn.setAttribute("aria-label", "Project actions");
  actionsBtn.setAttribute("aria-haspopup", "menu");
  actionsBtn.setAttribute("aria-expanded", "false");

  let currentView: TerminalView = "grid";
  const viewToggle = createViewToggle((view) => {
    if (view === currentView) return;
    applyView(view);
    callbacks.onSetTerminalView(view);
  });
  const applyView = (view: TerminalView): void => {
    currentView = view;
    for (const [option, button] of viewToggle.buttons) {
      button.setAttribute("aria-pressed", String(option === view));
    }
  };

  subToolbar.append(
    splitControl,
    viewToggle.element,
    spacer,
    status,
    suspendBtn,
    resumeBtn,
    actionsBtn,
  );

  let emptyState: EmptyStateHandle | null = createProjectEmptyState();
  let currentProject: Project | null = null;
  let currentCliId = "shell";
  let showResume = false;
  let isDetached = false;
  let activeMenu: ProjectToolbarMenuHandle | null = null;

  host.replaceChildren(subToolbar, gridEl, emptyState.element);
  host.classList.add("inactive");

  const setProfile = (cliId: string): void => {
    const selected = resolveProfile(cliId);
    currentCliId = selected.id;
    for (const profile of ALL_PROFILES) {
      splitControl.classList.remove(`pane-badge--${profile.id}`);
    }
    const brand = selected.codeModeFor ?? selected.id;
    splitControl.classList.add(`pane-badge--${brand}`);
    setCliLabel(startBtn, brand, `Start ${profileLabel(currentCliId)}`);
    startBtn.title = `Start ${profileLabel(currentCliId)}`;
  };

  const closeActiveMenu = (): void => {
    activeMenu?.dispose();
    activeMenu = null;
  };

  const onStart = (): void => callbacks.onAddTerminal();
  const onProfileMenu = (): void => {
    const wasOpen = profileBtn.getAttribute("aria-expanded") === "true";
    closeActiveMenu();
    if (wasOpen) return;
    activeMenu = openProjectToolbarMenu({
      trigger: profileBtn,
      label: "Terminal type",
      align: "start",
      items: ALL_PROFILES.map(
        (profile, index): ProjectToolbarMenuItem => ({
          label: profileLabel(profile.id),
          profileId: profile.id,
          separatorBefore: !!profile.codeModeFor && !ALL_PROFILES[index - 1]?.codeModeFor,
          checked: profile.id === currentCliId,
          onSelect: () => {
            if (profile.id === currentCliId) return;
            setProfile(profile.id);
            callbacks.onSetActiveCli(profile.id);
          },
        }),
      ),
    });
  };
  const onSuspendAll = (): void => callbacks.onSuspendAll();
  const onResumeAll = (): void => callbacks.onResumeAll();
  const onProjectActions = (): void => {
    const wasOpen = actionsBtn.getAttribute("aria-expanded") === "true";
    closeActiveMenu();
    if (wasOpen) return;
    const path = currentProject?.path;
    activeMenu = openProjectToolbarMenu({
      trigger: actionsBtn,
      label: "Project actions",
      items: [
        {
          id: "layouts-menu",
          label: "Layouts…",
          onSelect: () => callbacks.onOpenLayoutsMenu(actionsBtn),
        },
        {
          id: "open-in-window",
          label: isDetached ? "Bring back" : "Open in window",
          onSelect: isDetached ? callbacks.onBringBack : callbacks.onOpenInWindow,
        },
        { id: "run-all", label: "Run command in all…", onSelect: callbacks.onRunInAll },
        {
          label: showResume ? "Resume all" : "Suspend all",
          onSelect: showResume ? callbacks.onResumeAll : callbacks.onSuspendAll,
        },
        { id: "reload-all", label: "Reload all", onSelect: callbacks.onReloadAll },
        { id: "close-all", label: "Close all", onSelect: callbacks.onCloseAll },
        // Offered with context mode off too: that is when leftover data gets cleaned up.
        {
          id: "clear-context-data",
          label: "Clear context mode data…",
          disabled: !path,
          onSelect: callbacks.onClearContextData,
        },
        {
          label: "Reveal in file manager",
          separatorBefore: true,
          disabled: !path,
          onSelect: () => {
            if (path) callbacks.onRevealFolder(path);
          },
        },
        {
          label: "Open in IDE",
          disabled: !path,
          onSelect: () => {
            if (path) callbacks.onOpenInEditor(path);
          },
        },
        {
          label: "Open in terminal",
          disabled: !path,
          onSelect: () => {
            if (path) callbacks.onOpenInShell(path);
          },
        },
      ],
    });
  };

  startBtn.addEventListener("click", onStart);
  profileBtn.addEventListener("click", onProfileMenu);
  suspendBtn.addEventListener("click", onSuspendAll);
  resumeBtn.addEventListener("click", onResumeAll);
  actionsBtn.addEventListener("click", onProjectActions);

  const setControlsDisabled = (disabled: boolean): void => {
    startBtn.disabled = disabled || isDetached;
    profileBtn.disabled = disabled || isDetached;
    suspendBtn.disabled = disabled || isDetached;
    resumeBtn.disabled = disabled || isDetached;
    actionsBtn.disabled = disabled;
    for (const button of viewToggle.buttons.values()) button.disabled = disabled || isDetached;
  };
  setControlsDisabled(true);

  return {
    setActiveProject(project: Project | null): void {
      closeActiveMenu();
      currentProject = project;
      const active = project !== null;
      host.classList.toggle("inactive", !active);
      setControlsDisabled(!active);
      if (active && emptyState) {
        emptyState.dispose();
        emptyState = null;
      } else if (!active && !emptyState) {
        emptyState = createProjectEmptyState();
        host.append(emptyState.element);
      }
    },
    setActiveCli(cliId: string): void {
      setProfile(cliId);
    },
    setTerminalView(view: TerminalView): void {
      applyView(view);
    },
    setSuspendResumeCounts(liveCount: number, suspendedCount: number): void {
      showResume = liveCount === 0 && suspendedCount > 0;
      suspendBtn.classList.toggle("hidden", showResume);
      resumeBtn.classList.toggle("hidden", !showResume);
      const parts: string[] = [];
      if (liveCount > 0) parts.push(`${liveCount} running`);
      if (suspendedCount > 0) parts.push(`${suspendedCount} suspended`);
      status.textContent = parts.join(" · ") || "No terminals";
      status.classList.toggle("is-idle", liveCount === 0 && suspendedCount === 0);
      status.classList.toggle("is-suspended", liveCount === 0 && suspendedCount > 0);
      if (isDetached) status.textContent = `${status.textContent} · in its own window`;
    },
    setDetached(detached: boolean): void {
      isDetached = detached;
      host.classList.toggle("detached", detached);
      setControlsDisabled(currentProject === null);
    },
    dispose(): void {
      closeActiveMenu();
      startBtn.removeEventListener("click", onStart);
      profileBtn.removeEventListener("click", onProfileMenu);
      suspendBtn.removeEventListener("click", onSuspendAll);
      resumeBtn.removeEventListener("click", onResumeAll);
      actionsBtn.removeEventListener("click", onProjectActions);
      emptyState?.dispose();
      emptyState = null;
      subToolbar.remove();
      host.classList.remove("project-pane", "inactive");
      if (originalParent && originalParent !== host)
        originalParent.insertBefore(gridEl, originalNext);
    },
  };
}
