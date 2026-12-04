import { describe, expect, it } from "vitest";
import { activityElement } from "./conversation-activity";
import { accessChoice } from "./conversation-settings";
import { ConversationTimeline } from "./conversation-timeline";
import { projectConversation, type ConversationTurn } from "./conversation-screen";

describe("conversation activity groups", () => {
  function fixture() {
    const list = document.createElement("div");
    const timeline = new ConversationTimeline(list, (turn) => {
      const el = document.createElement("article");
      el.dataset.role = turn.role;
      if (turn.role === "tool") el.append(activityElement(turn));
      else el.textContent = turn.text;
      return el;
    });
    return { list, timeline };
  }

  const prompt: ConversationTurn = { role: "user", text: "Read the file" };
  const call: ConversationTurn = {
    role: "tool",
    text: "Read",
    callId: "a",
    detail: '{"file_path":"package.json"}',
  };
  const step: ConversationTurn = { role: "assistant", commentary: true, text: "I’ll check." };
  const reply: ConversationTurn = { role: "assistant", text: "Version 1." };

  it("opens live activity, folds finished turns, and leaves the final answer visible", () => {
    const { list, timeline } = fixture();
    timeline.update([prompt, step, call], true, "a");
    const group = list.querySelector("details")!;
    expect(group.open).toBe(true);
    expect(group.firstElementChild?.textContent).toBe("1 tool call, 1 message");
    timeline.update([prompt, step, call, reply, prompt, call], true, "a");
    expect(list.children[1]).toBe(group);
    expect(group.open).toBe(false);
    expect(list.children[2].textContent).toBe(reply.text);
    expect((list.children[4] as HTMLDetailsElement).open).toBe(true);
  });

  it("folds consecutive commands into one row that keeps its disclosure while output streams", () => {
    const { list, timeline } = fixture();
    const run = (id: string, cmd: string, output?: string): ConversationTurn => ({
      role: "tool",
      text: "exec_command",
      callId: id,
      detail: JSON.stringify({ cmd }),
      ...(output === undefined ? {} : { output }),
    });
    timeline.update([prompt, run("a", "npm test", "ok"), run("b", "npm run lint")], true, "a");
    const row = list.querySelector<HTMLDetailsElement>(".conversation-run")!;
    expect(row.querySelector("summary strong")?.textContent).toBe("2 commands");
    expect(row.querySelector("summary .conversation-activity-target")?.textContent).toBe(
      "npm run lint",
    );
    expect(row.querySelector("summary .conversation-pill-running")).not.toBeNull();
    row.open = true;
    timeline.update(
      [prompt, run("a", "npm test", "ok"), run("b", "npm run lint", "ok"), reply],
      false,
      "a",
    );
    expect(list.querySelector(".conversation-run")).toBe(row);
    expect(row.open).toBe(true);
    expect(row.querySelector("summary .conversation-pill-running")).toBeNull();
    expect(row.querySelectorAll(".conversation-run-items .conversation-activity")).toHaveLength(2);
  });

  it("keeps user disclosure choices across output updates and isolates new sessions", () => {
    const { list, timeline } = fixture();
    timeline.update([prompt, call], true, "a");
    const group = list.querySelector("details")!;
    group.open = false;
    timeline.update([prompt, call], true, "a");
    expect(group.open).toBe(false);
    group.open = true;
    group.querySelector("details")!.open = true;
    timeline.update([prompt, { ...call, output: "1" }, reply], false, "a");
    expect(group.open).toBe(true);
    expect(group.querySelector("details")!.open).toBe(true);
    expect(group.textContent).toContain("Output");
    timeline.update([prompt, call, reply], false, "b");
    expect(list.querySelector("details")!.open).toBe(false);
    expect(list.querySelector<HTMLDetailsElement>("details details")!.open).toBe(false);
  });
});

describe("conversation session indicators", () => {
  const rows = (...lines: string[]) => lines.map((text) => ({ text }));
  const rule = "─".repeat(55);
  it("reads the Claude banner and footer separately from chat content", () => {
    const screen = projectConversation(
      "claude",
      rows(
        "▐▛███▛█   Claude Code v2.1.332",
        "▝▜██████▀  Opus 4.7 with high effort · Claude Max",
        "❯ bypass permissions on",
        "⏺ MODEL: Haiku 4.7/low",
        rule,
        "❯",
        rule,
        " HARN: CC │ MODEL: Sonnet 4.7/medium │ NODE: v26",
        " ⏵⏵ accept edits on (shift+tab to cycle)",
      ),
      5,
      2,
    );
    expect(screen.banner).toEqual({ model: "Opus 4.7", effort: "high" });
    expect(screen.footer).toEqual({ model: "Sonnet 4.7", effort: "medium", access: "acceptEdits" });
  });

  it("recognizes Codex status values and reserves Full access for an explicit unrestricted sandbox", () => {
    const screen = projectConversation(
      "codex",
      rows(
        "› full access",
        "• gpt-wrong low",
        "›",
        "GPT-6.2-Sol high · /project · Context 9% used",
      ),
      2,
      2,
    );
    expect(screen.footer).toEqual({ model: "GPT-6.2-Sol", effort: "high" });
    const draft = projectConversation(
      "codex",
      rows("› My draft", "Permissions: Full access", "? for shortcuts"),
      1,
      10,
    );
    expect(draft.input).toBe("terminal-draft");
    expect(draft.footer).toBeUndefined();
    const explicit = projectConversation(
      "codex",
      rows("›", "gpt-5.4 high · Permissions: Full access"),
      0,
      2,
    );
    expect(explicit.footer?.access).toBe("danger-full-access");
    for (const [agent, access, label] of [
      ["codex", "workspace-write", "Ask for approval"],
      ["codex", ":workspace", "Ask for approval"],
      ["codex", "auto-review", "Approve for me"],
      ["codex", "danger-full-access", "Full access"],
      ["claude", "auto", "Auto"],
      ["claude", "default", "Manual"],
      ["claude", "bypassPermissions", "Bypass permissions"],
    ] as const) {
      expect(accessChoice(agent, access)?.label).toBe(label);
    }
  });
});
