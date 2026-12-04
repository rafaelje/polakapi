import { describe, expect, it, vi } from "vitest";
import { agentPhase, applyAgentEvents, watchAgentPhase } from "./agent-state";

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));

describe("agent state from hooks", () => {
  it("maps hook events to phases for the pane, ignoring subagents", () => {
    const seen = vi.fn();
    const stop = watchAgentPhase("p1", seen);
    applyAgentEvents([{ ptyId: "p1", kind: "started" }]);
    expect(agentPhase("p1")).toBe("working");
    applyAgentEvents([{ ptyId: "p1:subagent:x", kind: "finished" }]);
    expect(agentPhase("p1")).toBe("working");
    applyAgentEvents([{ ptyId: "p1", kind: "permission" }]);
    expect(agentPhase("p1")).toBe("blocked");
    applyAgentEvents([{ ptyId: "p1", kind: "waiting" }]);
    expect(agentPhase("p1")).toBe("idle");
    applyAgentEvents([{ ptyId: "p1", kind: "ended" }]);
    expect(agentPhase("p1")).toBeUndefined();
    expect(seen).toHaveBeenCalledTimes(4);
    stop();
    applyAgentEvents([{ ptyId: "p1", kind: "started" }]);
    expect(seen).toHaveBeenCalledTimes(4);
  });
});
