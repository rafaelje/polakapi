import { renderConversationText } from "./conversation-content";
import { imageStrip, splitImages, type ImageSource } from "./conversation-images";
import { linkify } from "./conversation-links";
import type { ConversationFileLinks } from "./conversation-file-links";
import type { ConversationTurn } from "./conversation-screen";

const SVG = "http://www.w3.org/2000/svg";

const icons = {
  command: "M4 5.5h16v13H4zM7.5 10l2.5 2-2.5 2m4.5 0h4",
  read: "M7 3.5h7l4 4v13H7zM14 3.5V8h4M10 12.5h5m-5 3h3.5",
  edit: "m14.5 5.5 4 4L9 19H5v-4zM12.5 7.5l4 4",
  write: "M7 3.5h7l4 4v13H7zM14 3.5V8h4m-5.5 3.5v6m-3-3h6",
  search: "M10.5 4.5a6 6 0 1 1 0 12 6 6 0 0 1 0-12Zm4.3 10.3L19.5 19.5",
  web: "M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17Zm-8.5 8.5h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5S14.5 17.9 12 20.5C9.5 17.9 8.5 15.1 8.5 12S9.5 6.1 12 3.5Z",
  agent: "M12 3.5 14 10l6.5 2-6.5 2-2 6.5-2-6.5-6.5-2 6.5-2z",
  plan: "M9.5 6.5h10m-10 5.5h10m-10 5.5h10M4.5 6.5l1 1 2-2m-3 6.5 1 1 2-2m-3 6.5 1 1 2-2",
  tool: "M8.5 7 3.5 12l5 5m7-10 5 5-5 5",
  activity: "M3.5 12h4l2.5-6.5 4 13 2.5-6.5h4",
  chevron: "m9.5 6.5 5.5 5.5-5.5 5.5",
};
type IconName = Exclude<keyof typeof icons, "chevron">;

export function svgIcon(name: keyof typeof icons, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", icons[name]);
  svg.append(path);
  return svg;
}

function reasoningMark(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "conversation-reasoning-mark");
  for (const [cx, cy] of [
    [6, 3],
    [2.5, 9],
    [9.5, 9],
  ]) {
    const dot = document.createElementNS(SVG, "circle");
    dot.setAttribute("cx", String(cx));
    dot.setAttribute("cy", String(cy));
    dot.setAttribute("r", "1.25");
    svg.append(dot);
  }
  return svg;
}

export interface ActivityHeading {
  icon: IconName;
  verb: string;
  target: string;
  code?: boolean;
  added?: number;
  removed?: number;
  running?: boolean;
  failed?: boolean;
}

type Kind = "command" | "file" | "search" | "web" | "agent" | "plan" | "tool";

interface ToolDescription extends ActivityHeading {
  kind: Kind;
  parameters: Record<string, unknown>;
  nativeInput?: string;
  detail?: string;
  inputLabel: string;
  path?: string;
}

const SCREEN_VERB =
  /^(Ran|Running|Called|Calling|Edited|Editing|Added|Deleted|Searching|Searched|Explored|Updated plan)\b\s*([\s\S]*)$/;

const RULES: { match: RegExp; kind: Kind; icon: IconName; verb: string }[] = [
  {
    match: /^(?:exec_command|local_shell|bash|shell|ran|running)$/,
    kind: "command",
    icon: "command",
    verb: "Run",
  },
  { match: /^(?:read|read_file|view_image)$/, kind: "file", icon: "read", verb: "Read" },
  {
    match: /^(?:apply_patch|edit|multiedit|update|notebookedit|edited|editing)$/,
    kind: "file",
    icon: "edit",
    verb: "Edit",
  },
  { match: /^(?:write|create|added)$/, kind: "file", icon: "write", verb: "Write" },
  { match: /^deleted$/, kind: "file", icon: "edit", verb: "Delete" },
  {
    match: /^(?:grep|glob|search|searching|searched|ls|list)$/,
    kind: "search",
    icon: "search",
    verb: "Search",
  },
  { match: /^explored$/, kind: "search", icon: "search", verb: "Explore" },
  {
    match: /^(?:webfetch|fetch|websearch|web_search|web search)$/,
    kind: "web",
    icon: "web",
    verb: "Web",
  },
  { match: /^(?:task|agent)$/, kind: "agent", icon: "agent", verb: "Agent" },
  {
    match: /^(?:update_plan|todowrite|updated plan)$/,
    kind: "plan",
    icon: "plan",
    verb: "Plan",
  },
  { match: /^(?:called|calling)$/, kind: "tool", icon: "tool", verb: "Call" },
];

function fileName(path: string): string {
  const line = path
    .split("\n")[0]
    .trim()
    .replace(/[\\/]+$/, "");
  return line.replace(/^.*[\\/]/, "") || line;
}

function quoted(text: string): string {
  return "“" + text + "”";
}

function nativeArg(input: string | undefined, key: string): string | undefined {
  if (!input) return undefined;
  const match = new RegExp(key + ':\\s*"((?:[^"\\\\]|\\\\.)*)"').exec(input);
  return match?.[1];
}

function planProgress(items: unknown): string | undefined {
  if (!Array.isArray(items) || !items.length) return undefined;
  const done = items.filter(
    (item) => (item as { status?: unknown })?.status === "completed",
  ).length;
  return done + " of " + items.length + " done";
}

function diffStat(
  turn: ConversationTurn,
  text: string,
): Pick<ActivityHeading, "added" | "removed"> {
  const inline = /\(\+(\d+)\s+-(\d+)\)/.exec(text);
  if (inline) return { added: Number(inline[1]), removed: Number(inline[2]) };
  const detail = turn.detail ?? "";
  if (detail.startsWith("*** Begin Patch")) {
    const lines = detail.split("\n");
    return {
      added: lines.filter((line) => /^\+(?!\+\+)/.test(line)).length,
      removed: lines.filter((line) => /^-(?!--)/.test(line)).length,
    };
  }
  const added = /(\d+) additions?/.exec(detail);
  const removed = /(\d+) removals?/.exec(detail);
  if (!added && !removed) return {};
  return { added: Number(added?.[1] ?? 0), removed: Number(removed?.[1] ?? 0) };
}

function describeTool(turn: ConversationTurn): ToolDescription {
  const native = !turn.callId && /^([\w.:-]+)\(([\s\S]*)$/.exec(turn.text);
  const screen = !turn.callId && !native ? SCREEN_VERB.exec(turn.text) : null;
  const name = native ? native[1] : screen ? screen[1] : turn.text;
  const nativeInput = native ? native[2].replace(/\)$/, "") : undefined;
  const rest = screen ? screen[2].trim() : "";
  let args: Record<string, unknown> = {};
  if (turn.detail?.startsWith("{")) {
    try {
      args = JSON.parse(turn.detail) as Record<string, unknown>;
    } catch {
      /* Large previews can be clipped. */
    }
  }
  const text = (key: string): string | undefined =>
    typeof args[key] === "string" ? args[key] : undefined;
  const key = name.replace(/^functions\./, "").toLowerCase();
  const rule = RULES.find((candidate) => candidate.match.test(key));
  const command = text("command") ?? text("cmd");
  const patchPath = turn.detail?.startsWith("*** Begin Patch")
    ? /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(turn.detail)?.[1]
    : undefined;
  const file = text("file_path") ?? text("notebook_path") ?? text("path") ?? patchPath;

  const heading: ActivityHeading = {
    icon: rule?.icon ?? "tool",
    verb: rule?.verb ?? name.replace(/^functions\./, "").replace(/^mcp__[^_]+__/, ""),
    target: "",
    failed: turn.failed,
    running: turn.callId
      ? turn.output === undefined && !turn.failed
      : screen
        ? /ing$/.test(screen[1])
        : !!native && /^\s*Running…/m.test(turn.detail ?? ""),
  };
  const kind = rule?.kind ?? "tool";
  let written: string | undefined;

  if (kind === "command") {
    const description = text("description");
    const value = command ?? nativeInput ?? rest;
    heading.target = description ?? value;
    heading.code = !description && !!value;
  } else if (kind === "file") {
    const path = file ?? nativeInput ?? rest.replace(/\s*\(\+\d+\s+-\d+\)\s*$/, "");
    heading.target = path ? fileName(path) : "";
    if (path) written = path.split("\n")[0].trim();
    if (heading.icon === "edit" || heading.icon === "write")
      Object.assign(heading, diffStat(turn, rest));
  } else if (kind === "search") {
    if (screen?.[1] === "Explored") {
      heading.target = (turn.detail ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" · ");
    } else {
      const pattern = text("pattern") ?? text("query") ?? nativeArg(nativeInput, "pattern");
      const where = text("path") ?? nativeArg(nativeInput, "path");
      heading.target = pattern
        ? quoted(pattern) + (where ? " in " + fileName(where) : "")
        : (nativeInput ?? rest);
    }
  } else if (kind === "web") {
    const url = text("url") ?? (nativeInput && /^\S+:\/\//.test(nativeInput) ? nativeInput : "");
    const query = text("query") ?? nativeArg(nativeInput, "query");
    heading.verb = url ? "Fetch" : "Search";
    heading.target = url ? url.replace(/^\w+:\/\/(?:www\.)?/, "") : query ? quoted(query) : "";
  } else if (kind === "agent") {
    heading.target = text("description") ?? text("prompt") ?? nativeInput ?? "";
  } else if (kind === "plan") {
    const progress = planProgress(args.plan ?? args.todos);
    if (progress) heading.target = progress;
    else if (turn.detail) {
      const lines = turn.detail.split("\n").filter((line) => /[□☐✔☒✓]/.test(line));
      const done = lines.filter((line) => /[✔☒✓]/.test(line)).length;
      if (lines.length) heading.target = done + " of " + lines.length + " done";
    }
  } else {
    const target =
      text("description") ??
      text("pattern") ??
      text("query") ??
      text("url") ??
      file ??
      nativeInput ??
      rest;
    const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
    if (mcp) {
      const server = mcp[1].replace(/[-_]?mcp$/i, "");
      const action = mcp[2].startsWith(server + "_") ? mcp[2].slice(server.length + 1) : mcp[2];
      heading.verb = (server.charAt(0).toUpperCase() + server.slice(1)).replace(/[-_]/g, " ");
      heading.target = action.replace(/_/g, " ") + (target ? " · " + target : "");
    } else heading.target = target ?? "";
  }
  heading.target = heading.target.replace(/\s+/g, " ").trim();

  const plainCommand = kind === "command" && command !== undefined;
  const parameters = plainCommand
    ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== "command" && key !== "cmd"))
    : {};
  return {
    ...heading,
    kind,
    parameters,
    nativeInput,
    detail: plainCommand ? command : turn.detail,
    inputLabel: plainCommand ? "Command" : turn.callId ? "Input" : "Details",
    path: heading.icon === "edit" || heading.icon === "write" ? written : undefined,
  };
}

export function toolKind(turn: ConversationTurn): Kind | undefined {
  return turn.role === "tool" ? describeTool(turn).kind : undefined;
}

export function toolHeading(turn: ConversationTurn): ActivityHeading {
  return describeTool(turn);
}

function describeActivity(turn: ConversationTurn): ActivityHeading {
  if (turn.role === "tool-result") return { icon: "tool", verb: "Result", target: "" };
  const words = /^(\S+)\s*([\s\S]*)$/.exec(turn.text.trim());
  const verb = words?.[1] ?? turn.text;
  const icon: IconName = /^read$/i.test(verb)
    ? "read"
    : /^(?:ran|run)$/i.test(verb)
      ? "command"
      : /^(?:searched|listed)$/i.test(verb)
        ? "search"
        : /^(?:edited|wrote)$/i.test(verb)
          ? "edit"
          : "activity";
  return { icon, verb, target: words?.[2] ?? "" };
}

export function fillHeading(
  heading: HTMLElement,
  parts: ActivityHeading,
  expandable: boolean,
): void {
  const verb = document.createElement("strong");
  verb.textContent = parts.verb;
  heading.replaceChildren(svgIcon(parts.icon, "conversation-activity-icon"), verb);
  if (parts.target) {
    const target = document.createElement("span");
    target.className = "conversation-activity-target" + (parts.code ? " is-code" : "");
    target.textContent = parts.target;
    target.title = parts.target;
    heading.append(target);
  }
  if (parts.added !== undefined || parts.removed !== undefined) {
    const stat = document.createElement("span");
    stat.className = "conversation-activity-stat";
    const added = document.createElement("ins");
    added.textContent = "+" + (parts.added ?? 0);
    const removed = document.createElement("del");
    removed.textContent = "−" + (parts.removed ?? 0);
    stat.append(added, removed);
    heading.append(stat);
  }
  const end = document.createElement("span");
  end.className = "conversation-activity-end";
  if (parts.failed) {
    const error = document.createElement("span");
    error.className = "conversation-pill conversation-tool-error";
    error.textContent = "Error";
    end.append(error);
  } else if (parts.running) {
    const running = document.createElement("span");
    running.className = "conversation-pill conversation-pill-running";
    running.textContent = "Running…";
    end.append(running);
  }
  if (expandable) end.append(svgIcon("chevron", "conversation-activity-chevron"));
  if (end.childNodes.length) heading.append(end);
}

function reasoningElement(turn: ConversationTurn, files?: ConversationFileLinks): HTMLElement {
  const headingMatch = /^\*\*([^*\n]+)\*\*(?:\s*\n|$)/.exec(turn.text);
  const bodyText = headingMatch ? turn.text.slice(headingMatch[0].length).trimStart() : turn.text;
  const box = document.createElement("div");
  box.className = "conversation-activity activity-reasoning";
  const text = document.createElement("div");
  text.className = "conversation-reasoning-text";
  if (headingMatch) {
    const title = document.createElement("strong");
    title.className = "conversation-reasoning-title";
    title.textContent = headingMatch[1];
    text.append(title);
  }
  if (bodyText) text.append(renderConversationText(bodyText, true, files));
  box.append(reasoningMark(), text);
  return box;
}

export function activityElement(
  turn: ConversationTurn,
  files?: ConversationFileLinks,
): HTMLElement {
  if (turn.role === "reasoning") return reasoningElement(turn, files);
  const tool = turn.role === "tool" ? describeTool(turn) : undefined;
  const kind = tool?.kind ?? "activity";
  const hasBody =
    tool?.nativeInput !== undefined ||
    turn.detail !== undefined ||
    turn.output !== undefined ||
    turn.role === "tool-result";
  const box = document.createElement(hasBody ? "details" : "div");
  box.className = "conversation-activity activity-" + kind;
  const heading = document.createElement(hasBody ? "summary" : "div");
  heading.className = "conversation-activity-heading";
  fillHeading(heading, tool ?? describeActivity(turn), hasBody);
  box.append(heading);
  if (!hasBody) return box;
  const body = document.createElement("div");
  body.className = "conversation-activity-body";
  const block = (label: string, text: string) => {
    const name = document.createElement("span");
    name.className = "conversation-activity-label";
    name.textContent = label;
    const pre = document.createElement("pre");
    pre.append(linkify(text || "(empty)", undefined, "block"));
    body.append(name, pre);
  };
  if (tool?.nativeInput !== undefined) block("Input", tool.nativeInput);
  if (turn.detail !== undefined) block(tool?.inputLabel ?? "Details", tool?.detail ?? turn.detail);
  if (tool && Object.keys(tool.parameters).length)
    block("Parameters", JSON.stringify(tool.parameters, null, 2));
  const result = turn.role === "tool-result" ? turn.text : turn.output;
  const output = result === undefined ? undefined : splitImages(result);
  if (output) block("Output", output.text);
  box.append(body);
  const sources: ImageSource[] = (output?.paths ?? []).map((path) => ({ path }));
  if (tool?.path && /\.html?$/i.test(tool.path) && !turn.failed)
    sources.push({ path: tool.path, mentioned: true });
  if (!sources.length) return box;
  const stack = document.createElement("div");
  stack.className = "conversation-activity-stack";
  stack.append(box, imageStrip(sources, files && ((path) => files.locate(path))));
  return stack;
}
