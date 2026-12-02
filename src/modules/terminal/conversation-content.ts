import { classifyLinkText, findAbsolutePaths, openLinkFromText } from "./terminal-links";

export interface ConversationImage {
  name: string;
  url: string;
  path: string;
}

export function imageButton(
  image: ConversationImage,
  open: (image: ConversationImage) => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "conversation-image";
  button.title = "View " + image.name;
  const thumbnail = document.createElement("img");
  thumbnail.src = image.url;
  thumbnail.alt = image.name;
  button.append(thumbnail);
  button.addEventListener("click", () => open(image));
  return button;
}

function linkify(text: string): DocumentFragment {
  const content = document.createDocumentFragment();
  const matches = [...text.matchAll(/https?:\/\/[^\s<>"`]+/gi)].map((match) => {
    const target = classifyLinkText(match[0]);
    return { start: match.index, text: target?.kind === "url" ? target.url : match[0] };
  });
  matches.push(...findAbsolutePaths(text));
  let offset = 0;
  for (const match of matches.sort((a, b) => a.start - b.start || b.text.length - a.text.length)) {
    if (match.start < offset) continue;
    content.append(text.slice(offset, match.start));
    const link = document.createElement("a");
    link.textContent = match.text;
    link.href = match.text;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      openLinkFromText(match.text);
    });
    content.append(link);
    offset = match.start + match.text.length;
  }
  content.append(text.slice(offset));
  return content;
}

export function renderConversationText(text: string, markdown = false): DocumentFragment {
  if (!markdown) return linkify(text);
  const content = document.createDocumentFragment();
  const tokens =
    /```([^\n]*)\n([\s\S]*?)(?:\n?```|$)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let offset = 0;
  for (const token of text.matchAll(tokens)) {
    content.append(linkify(text.slice(offset, token.index)));
    if (token[2] !== undefined) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = token[2];
      pre.append(code);
      content.append(pre);
    } else if (token[3] || token[4]) {
      const span = document.createElement(token[3] ? "code" : "strong");
      span.textContent = token[3] || token[4];
      content.append(span);
    } else {
      const a = document.createElement("a");
      a.href = token[6];
      a.textContent = token[5];
      a.addEventListener("click", (event) => {
        event.preventDefault();
        openLinkFromText(token[6]);
      });
      content.append(a);
    }
    offset = token.index + token[0].length;
  }
  content.append(linkify(text.slice(offset)));
  return content;
}
