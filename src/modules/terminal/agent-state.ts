import { emit, listen } from "@tauri-apps/api/event";

export type AgentPhase = "working" | "blocked" | "idle";

export interface AgentHookEvent {
  ptyId: string;
  kind: "started" | "finished" | "ended" | "permission" | "waiting";
}

const EVENT = "agent-hook-events";
const phases = new Map<string, AgentPhase>();
const watchers = new Map<string, Set<() => void>>();
let listening = false;

const phaseOf: Record<AgentHookEvent["kind"], AgentPhase | null> = {
  started: "working",
  permission: "blocked",
  finished: "idle",
  waiting: "idle",
  ended: null,
};

export function applyAgentEvents(events: readonly AgentHookEvent[]): void {
  const touched = new Set<string>();
  for (const { ptyId, kind } of events) {
    if (ptyId.includes(":subagent:")) continue;
    const phase = phaseOf[kind];
    if (phase) phases.set(ptyId, phase);
    else phases.delete(ptyId);
    touched.add(ptyId);
  }
  for (const ptyId of touched) watchers.get(ptyId)?.forEach((notify) => notify());
}

export function broadcastAgentEvents(events: readonly AgentHookEvent[]): void {
  if (events.length) void emit(EVENT, events).catch(() => applyAgentEvents(events));
}

export function agentPhase(ptyId: string): AgentPhase | undefined {
  return phases.get(ptyId);
}

export function watchAgentPhase(ptyId: string, notify: () => void): () => void {
  if (!listening) {
    listening = true;
    void listen<AgentHookEvent[]>(EVENT, (event) => applyAgentEvents(event.payload)).catch(() => {
      listening = false;
    });
  }
  const set = watchers.get(ptyId) ?? new Set();
  set.add(notify);
  watchers.set(ptyId, set);
  return () => {
    set.delete(notify);
    if (!set.size) watchers.delete(ptyId);
  };
}
