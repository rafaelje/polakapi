import { marked, type Token, type MarkedToken } from "marked";
import { terminalTables } from "./conversation-tables";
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

function tokensContent(tokens: Token[]): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const append = (tag: string, children: Token[]) => {
    const element = document.createElement(tag);
    element.append(tokensContent(children));
    fragment.append(element);
    return element;
  };
  for (const token of tokens as MarkedToken[]) {
    switch (token.type) {
      case "space":
        break;
      case "br":
      case "hr":
        fragment.append(document.createElement(token.type));
        break;
      case "paragraph":
        append("p", token.tokens);
        break;
      case "heading":
        append("h" + Math.min(6, token.depth + 2), token.tokens);
        break;
      case "strong":
      case "em":
      case "del":
      case "blockquote":
        append(token.type, token.tokens);
        break;
      case "text":
        fragment.append(token.tokens ? tokensContent(token.tokens) : linkify(token.text));
        break;
      case "html":
      case "escape":
        fragment.append(document.createTextNode(token.text));
        break;
      case "codespan":
      case "code": {
        const code = document.createElement("code");
        code.textContent = token.text;
        if (token.type === "codespan") fragment.append(code);
        else {
          const pre = document.createElement("pre");
          pre.append(code);
          fragment.append(pre);
        }
        break;
      }
      case "link": {
        const target = classifyLinkText(token.href);
        if (!target) {
          fragment.append(tokensContent(token.tokens));
          break;
        }
        const link = append("a", token.tokens) as HTMLAnchorElement;
        for (const nested of link.querySelectorAll("a")) nested.replaceWith(...nested.childNodes);
        link.href = token.href;
        link.onclick = (event) => {
          event.preventDefault();
          openLinkFromText(token.href);
        };
        break;
      }
      case "image":
        fragment.append(document.createTextNode(token.text || "Image"));
        break;
      case "list": {
        const list = document.createElement(token.ordered ? "ol" : "ul");
        if (list instanceof HTMLOListElement && typeof token.start === "number")
          list.start = token.start;
        for (const item of token.items) {
          const li = document.createElement("li");
          li.append(tokensContent(item.tokens));
          list.append(li);
        }
        fragment.append(list);
        break;
      }
      case "table": {
        const frame = document.createElement("div");
        frame.className = "conversation-table";
        const table = document.createElement("table");
        for (const [index, cells] of [token.header, ...token.rows].entries()) {
          const section =
            index === 0 ? table.createTHead() : (table.tBodies[0] ?? table.createTBody());
          const row = section.insertRow();
          for (const cell of cells) {
            const el = document.createElement(index === 0 ? "th" : "td");
            if (el instanceof HTMLTableCellElement && index === 0) el.scope = "col";
            el.append(tokensContent(cell.tokens));
            row.append(el);
          }
        }
        frame.append(table);
        fragment.append(frame);
        break;
      }
      default:
        fragment.append(document.createTextNode(token.raw));
    }
  }
  return fragment;
}

export function renderConversationText(text: string, markdown = false): DocumentFragment {
  if (!markdown) return linkify(text);
  return tokensContent(marked.lexer(terminalTables(text), { gfm: true }));
}
