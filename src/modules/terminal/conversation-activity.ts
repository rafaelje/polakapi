import { renderConversationText } from "./conversation-content";
import { linkify } from "./conversation-links";
import type { ConversationFileLinks } from "./conversation-file-links";
import type { ConversationTurn } from "./conversation-screen";

const icons = {
  reasoning:
    "M12 5c-2-4-7-2-7 2-3 1-3 6 0 7-1 4 3 7 7 4 4 3 8 0 7-4 3-1 3-6 0-7 0-4-5-6-7-2Zm0 0v13M5 7l3 2m11-2-3 2M5 14l3-1m11 1-3-1",
  command: "m4 6 6 6-6 6m9 0h7",
  file: "M6 3h8l4 4v14H6zM14 3v5h4M9 13h6m-6 3h4",
  tool: "m9 5-6 7 6 7m6-14 6 7-6 7",
  activity: "M3 12h4l3-7 4 14 3-7h4",
};

function describeTool(turn: ConversationTurn) {
  const native = !turn.callId && /^([\w.:-]+)\(([\s\S]*)$/.exec(turn.text);
  const name = native ? native[1] : turn.text;
  const nativeInput = native ? native[2].replace(/\)$/, "") : undefined;
  let args: Record<string, unknown> = {};
  if (turn.detail?.startsWith("{")) {
    try {
      args = JSON.parse(turn.detail) as Record<string, unknown>;
    } catch {
      /* Large previews can be clipped. */
    }
  }
  const command = args.command ?? args.cmd;
  const patchPath = turn.detail?.startsWith("*** Begin Patch")
    ? /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(turn.detail)?.[1]
    : undefined;
  const file = args.file_path ?? args.path ?? patchPath ?? nativeInput;
  const shortPath =
    typeof file === "string"
      ? file.split("\n")[0].replace(/^(?:\/|[A-Za-z]:[\\/]).*[\\/]([^\\/]+)$/, "$1")
      : "";
  let kind: keyof typeof icons = "tool";
  let title = name;
  if (/^(?:(?:functions\.)?exec_command|bash|shell|ran|running)\b/i.test(name)) {
    kind = "command";
    const value = typeof command === "string" ? command : nativeInput;
    if (value)
      title =
        (turn.output !== undefined || turn.failed || native ? "Ran " : "Running ") + value.trim();
  } else if (
    /^(?:(?:functions\.)?apply_patch|read|edit|multiedit|write|edited|editing|added|deleted)\b/i.test(
      name,
    )
  ) {
    kind = "file";
    if (shortPath) {
      const verb = /^read$/i.test(name) ? "Read" : /^write$/i.test(name) ? "Write" : "Edit";
      title = verb + " " + shortPath;
    }
  } else {
    const target = args.pattern ?? args.query ?? args.url ?? nativeInput;
    if (typeof target === "string") title += " " + target;
  }
  const plainCommand = kind === "command" && typeof command === "string";
  const parameters = plainCommand
    ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== "command" && key !== "cmd"))
    : {};
  return {
    kind,
    title: title.replace(/\s+/g, " ").trim(),
    parameters,
    nativeInput,
    detail: plainCommand ? command : turn.detail,
    inputLabel: plainCommand ? "Command" : turn.callId ? "Input" : "Details",
  };
}

export function activityElement(
  turn: ConversationTurn,
  files?: ConversationFileLinks,
): HTMLElement {
  const tool = turn.role === "tool" ? describeTool(turn) : undefined;
  const reasoning = turn.role === "reasoning";
  const kind = tool?.kind ?? (reasoning ? "reasoning" : "activity");
  const headingMatch = reasoning && /^\*\*([^*\n]+)\*\*(?:\s*\n|$)/.exec(turn.text);
  const bodyText = headingMatch ? turn.text.slice(headingMatch[0].length).trimStart() : turn.text;
  const title = reasoning
    ? headingMatch
      ? headingMatch[1]
      : "Reasoning summary"
    : (tool?.title ?? (turn.role === "tool-result" ? "Tool result" : turn.text));
  const hasBody =
    tool?.nativeInput !== undefined ||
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
  if (tool) name.title = title;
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
    body.append(renderConversationText(bodyText, true, files));
    box.append(body);
  } else {
    const block = (label: string, text: string) => {
      const name = document.createElement("span");
      name.className = "conversation-activity-label";
      name.textContent = label;
      const pre = document.createElement("pre");
      pre.append(linkify(text || "(empty)", undefined, "block"));
      box.append(name, pre);
    };
    if (tool?.nativeInput !== undefined) block("Input", tool.nativeInput);
    if (turn.detail !== undefined)
      block(tool?.inputLabel ?? "Details", tool?.detail ?? turn.detail);
    if (tool && Object.keys(tool.parameters).length)
      block("Parameters", JSON.stringify(tool.parameters, null, 2));
    if (turn.output !== undefined) block("Output", turn.output);
    if (turn.role === "tool-result") block("Output", turn.text);
  }
  return box;
}
