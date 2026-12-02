import { renderConversationText } from "./conversation-content";
import type { ConversationTurn } from "./conversation-screen";

function toolTarget(detail: string | undefined): string {
  if (!detail?.startsWith("{")) return "";
  try {
    const args = JSON.parse(detail) as Record<string, unknown>;
    for (const key of ["command", "cmd", "file_path", "path", "pattern", "query", "url"]) {
      if (typeof args[key] === "string") return args[key].split("\n")[0];
    }
  } catch {
    // Large argument previews can end in a truncation marker.
  }
  return "";
}

export function activityElement(turn: ConversationTurn): HTMLElement {
  const reasoning = turn.role === "reasoning";
  const title = reasoning
    ? "Reasoning summary"
    : turn.role === "tool-result"
      ? "Tool result"
      : turn.text;
  const hasBody =
    reasoning ||
    turn.detail !== undefined ||
    turn.output !== undefined ||
    turn.role === "tool-result";
  const box = document.createElement(hasBody ? "details" : "div");
  box.className = "conversation-activity";
  const heading = document.createElement(hasBody ? "summary" : "span");
  heading.textContent = title;
  if (turn.failed) {
    const error = document.createElement("span");
    error.className = "conversation-tool-error";
    error.textContent = "Error";
    heading.append(" ", error);
  }
  const target = toolTarget(turn.detail);
  if (target) {
    const hint = document.createElement("code");
    hint.className = "conversation-tool-target";
    hint.textContent = target;
    heading.append(" ", hint);
  }
  box.append(heading);
  if (reasoning) {
    (box as HTMLDetailsElement).open = true;
    const body = document.createElement("div");
    body.className = "conversation-reasoning-text";
    body.append(renderConversationText(turn.text, true));
    box.append(body);
  } else {
    const block = (label: string, text: string) => {
      const name = document.createElement("span");
      name.className = "conversation-activity-label";
      name.textContent = label;
      const pre = document.createElement("pre");
      pre.textContent = text || "(empty)";
      box.append(name, pre);
    };
    if (turn.detail !== undefined) block(turn.callId ? "Input" : "Details", turn.detail);
    if (turn.output !== undefined) block("Output", turn.output);
    if (turn.role === "tool-result") block("Output", turn.text);
  }
  return box;
}
