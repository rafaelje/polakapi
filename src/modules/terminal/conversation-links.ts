import type { ConversationFileLinks } from "./conversation-file-links";
import {
  classifyLinkText,
  findAbsolutePaths,
  openLinkTarget,
  type TerminalLinkTarget,
} from "./terminal-links";

const WEB_WORD = /(?:^|[\s([<="'\x60])((?:https?:\/\/|localhost:|[\w-]+\.)[^\s<>"'\x60]+)/gi;

function webTarget(text: string): Extract<TerminalLinkTarget, { kind: "url" }> | null {
  const explicit = /^https?:\/\//i.test(text);
  const local = /^(?:localhost|127\.0\.0\.1):\d+(?:[/?#]|$)/i.test(text);
  if (!explicit && !local && !/^[\w-]+\./.test(text)) return null;
  const href = explicit ? text : (local ? "http://" : "https://") + text;
  try {
    const url = new URL(href);
    if (!explicit && (url.username || url.password)) return null;
    if (
      !explicit &&
      !local &&
      !/^(?:www\.[\w.-]+|[\w.-]+\.(?:com|org|net|io|dev|app))$/i.test(url.hostname)
    )
      return null;
    return { kind: "url", url: href };
  } catch {
    return null;
  }
}

export function conversationLink(
  label: Node | string,
  href: string,
  target: TerminalLinkTarget,
): HTMLAnchorElement {
  const link = document.createElement("a");
  link.append(label);
  link.href = target.kind === "url" ? target.url : href;
  link.onclick = (event) => {
    event.preventDefault();
    void openLinkTarget(target).catch(console.error);
  };
  return link;
}

export function markdownTarget(href: string): TerminalLinkTarget | null {
  return /^https?:\/\//i.test(href) ? webTarget(href) : (classifyLinkText(href) ?? webTarget(href));
}

export function linkify(
  text: string,
  files?: ConversationFileLinks,
  mode: "text" | "inline" | "block" = "text",
): DocumentFragment {
  const content = document.createDocumentFragment();
  const matches: { start: number; text: string; href: string; target: TerminalLinkTarget }[] = [];
  for (const match of text.matchAll(WEB_WORD)) {
    const raw = match[1];
    let value = raw;
    if (mode === "text" || raw !== text) {
      value = value.replace(/[.,;!]+$/, "");
      if (value.endsWith(")") && value.split(")").length > value.split("(").length)
        value = value.slice(0, -1);
    }
    const target = webTarget(value);
    if (target)
      matches.push({
        start: match.index + match[0].length - raw.length,
        text: value,
        href: target.url,
        target,
      });
  }
  if (mode !== "block") {
    for (const match of findAbsolutePaths(text)) {
      const target = classifyLinkText(match.text);
      if (target) matches.push({ ...match, href: match.text, target });
    }
  }
  const appendText = (value: string) =>
    content.append(files?.text(value, mode === "inline") ?? value);
  let offset = 0;
  for (const match of matches.sort((a, b) => a.start - b.start || b.text.length - a.text.length)) {
    if (match.start < offset) continue;
    appendText(text.slice(offset, match.start));
    content.append(conversationLink(match.text, match.href, match.target));
    offset = match.start + match.text.length;
  }
  appendText(text.slice(offset));
  return content;
}
