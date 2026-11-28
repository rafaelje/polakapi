import { terminalLayoutsEqual } from "../../terminal/terminal-layout";
import { equalStringArrays } from "../../terminal/terminal-spec-utils";
import type {
  ProjectId,
  TerminalLayoutNode,
  TerminalSpec,
  TerminalView,
  WorkspacesState,
} from "./types";
import { mapProjectInWorkspace, mapWorkspaces } from "./workspaces-reducer-helpers";

// ---------------------------------------------------------------------------
// F2: per-project terminal specs.
// All helpers are no-ops (identity-preserving) when the project is missing or
// when the requested mutation would not change anything. Split out of
// `workspaces-reducer.ts` to keep each reducer file focused on one concern.
// ---------------------------------------------------------------------------

/** Append a terminal spec to the project's `terminals` array. */
export function addTerminalSpec(
  state: WorkspacesState,
  projectId: ProjectId,
  spec: TerminalSpec,
): WorkspacesState {
  return mapWorkspaces(state, (w) =>
    mapProjectInWorkspace(w, projectId, (p) => ({
      ...p,
      terminals: [...(p.terminals ?? []), spec],
    })),
  );
}

/** Remove the spec with `terminalId` from the project's `terminals` array. */
export function removeTerminalSpec(
  state: WorkspacesState,
  projectId: ProjectId,
  terminalId: string,
): WorkspacesState {
  return mapWorkspaces(state, (w) =>
    mapProjectInWorkspace(w, projectId, (p) => {
      const list = p.terminals;
      if (!list || list.length === 0) return p;
      const next = list.filter((t) => t.id !== terminalId);
      if (next.length === list.length) return p;
      return { ...p, terminals: next };
    }),
  );
}

/**
 * Apply a partial patch to a single terminal spec. The spec's `id` is never
 * patched. Returns the original state object when the patch would not change
 * any field (identity preservation, useful for downstream === comparisons).
 */
export function updateTerminalSpec(
  state: WorkspacesState,
  projectId: ProjectId,
  terminalId: string,
  patch: Partial<Omit<TerminalSpec, "id">>,
): WorkspacesState {
  return mapWorkspaces(state, (w) =>
    mapProjectInWorkspace(w, projectId, (p) => {
      const list = p.terminals;
      if (!list || list.length === 0) return p;
      let changed = false;
      const next = list.map((t) => {
        if (t.id !== terminalId) return t;
        const merged: TerminalSpec = { ...t, ...patch, id: t.id };
        if (shallowEqualSpec(t, merged)) return t;
        changed = true;
        return merged;
      });
      return changed ? { ...p, terminals: next } : p;
    }),
  );
}

/**
 * Replace the entire `terminals` array for a project. Used by the router
 * during full-restore writes so we get one persistence write instead of N.
 */
export function replaceTerminalSpecs(
  state: WorkspacesState,
  projectId: ProjectId,
  specs: TerminalSpec[],
): WorkspacesState {
  return mapWorkspaces(state, (w) =>
    mapProjectInWorkspace(w, projectId, (p) => ({ ...p, terminals: specs })),
  );
}

/**
 * Set the per-project active CLI id (the chip row selection). Passing an empty
 * string or "shell" clears the field so older payloads stay clean.
 */
export function setProjectActiveCli(
  state: WorkspacesState,
  projectId: ProjectId,
  cliId: string,
): WorkspacesState {
  const normalized = cliId && cliId !== "shell" ? cliId : undefined;
  return mapWorkspaces(state, (w) =>
    mapProjectInWorkspace(w, projectId, (p) =>
      p.activeCliId === normalized ? p : { ...p, activeCliId: normalized },
    ),
  );
}

/** Grid is the default, so it clears the field instead of storing it. */
export function setProjectTerminalView(
  state: WorkspacesState,
  projectId: ProjectId,
  view: TerminalView,
): WorkspacesState {
  const normalized = view === "tabs" ? "tabs" : undefined;
  return mapWorkspaces(state, (w) =>
    mapProjectInWorkspace(w, projectId, (p) =>
      p.terminalView === normalized ? p : { ...p, terminalView: normalized },
    ),
  );
}

export function setProjectTerminalLayout(
  state: WorkspacesState,
  projectId: ProjectId,
  layout: TerminalLayoutNode | null,
): WorkspacesState {
  const normalized = layout ?? undefined;
  return mapWorkspaces(state, (workspace) =>
    mapProjectInWorkspace(workspace, projectId, (project) =>
      terminalLayoutsEqual(project.terminalLayout, normalized)
        ? project
        : { ...project, terminalLayout: normalized },
    ),
  );
}

function shallowEqualSpec(a: TerminalSpec, b: TerminalSpec): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.cwd === b.cwd &&
    a.startupCmd === b.startupCmd &&
    a.cliId === b.cliId &&
    a.suspended === b.suspended &&
    a.lastShellCommand === b.lastShellCommand &&
    a.lastShellCommandAlias === b.lastShellCommandAlias &&
    equalStringArrays(a.launchArgs, b.launchArgs)
  );
}
