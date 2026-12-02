import { renderConversationText } from "./conversation-content";
import type { ConversationTurn } from "./conversation-screen";

const icons = {
  reasoning:
    "M12 5c-2-4-7-2-7 2-3 1-3 6 0 7-1 4 3 7 7 4 4 3 8 0 7-4 3-1 3-6 0-7 0-4-5-6-7-2Zm0 0v13M5 7l3 2m11-2-3 2M5 14l3-1m11 1-3-1",
  command: "m4 6 6 6-6 6m9 0h7",
  file: "M6 3h8l4 4v14H6zM14 3v5h4M9 13h6m-6 3h4",
  tool: "m9 5-6 7 6 7m6-14 6 7-6 7",
  activity: "M3 12h4l3-7 4 14 3-7h4",
};

function toolTarget(detail: string | undefined): string {
  if (!detail) return "";
  if (detail.startsWith("*** Begin Patch"))
    return /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(detail)?.[1] ?? "";
  if (!detail.startsWith("{")) return "";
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

function activityKind(turn: ConversationTurn): keyof typeof icons {
  if (turn.role === "reasoning") return "reasoning";
  if (turn.role !== "tool") return "activity";
  if (/^(?:(?:functions\.)?exec_command|bash|shell|ran|running)\b/i.test(turn.text))
    return "command";
  if (
    /^(?:(?:functions\.)?apply_patch|read|edit|multiedit|write|edited|editing|added|deleted)\b/i.test(
      turn.text,
    )
  )
    return "file";
  return "tool";
}

export function activityElement(turn: ConversationTurn): HTMLElement {
  const kind = activityKind(turn);
  const reasoning = kind === "reasoning";
  const headingMatch = reasoning && /^\*\*([^*\n]+)\*\*(?:\s*\n|$)/.exec(turn.text);
  const bodyText = headingMatch ? turn.text.slice(headingMatch[0].length).trimStart() : turn.text;
  const title = reasoning
    ? headingMatch
      ? headingMatch[1]
      : "Reasoning summary"
    : turn.role === "tool-result"
      ? "Tool result"
      : turn.text;
  const hasBody =
    (reasoning && !!bodyText) ||
    turn.detail !== undefined ||
    turn.output !== undefined ||
    turn.role === "tool-result";
  const box = document.createElement(hasBody ? "details" : "div");
  box.className = "conversation-activity activity-" + kind;
  const heading = document.createElement(hasBody ? "summary" : "div");
  heading.className = "conversation-activity-heading";
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(icon.namespaceURI, "path");
  path.setAttribute("d", icons[kind]);
  icon.append(path);
  const name = document.createElement("strong");
  name.textContent = title;
  heading.append(icon, name);
  const target = turn.role === "tool" && toolTarget(turn.detail);
  if (target) {
    const hint = document.createElement("code");
    hint.className = "conversation-tool-target";
    hint.textContent = target;
    hint.title = target;
    heading.append(hint);
  }
  if (turn.failed) {
    const error = document.createElement("span");
    error.className = "conversation-tool-error";
    error.textContent = "Error";
    heading.append(error);
  }
  box.append(heading);
  if (reasoning && hasBody) {
    (box as HTMLDetailsElement).open = true;
    const body = document.createElement("div");
    body.className = "conversation-reasoning-text";
    body.append(renderConversationText(bodyText, true));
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
