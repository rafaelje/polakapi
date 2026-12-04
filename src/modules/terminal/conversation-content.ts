import { marked, type Token, type MarkedToken, type Tokens } from "marked";
import type { ConversationFileLinks } from "./conversation-file-links";
import { terminalTables } from "./conversation-tables";
import { conversationLink, linkify, markdownTarget } from "./conversation-links";

export interface ConversationImage {
  name: string;
  url: string;
  path: string;
}

export function updateConversationMessage(parent: Node, content: Node): void {
  let previous = parent.firstChild;
  for (const child of [...content.childNodes]) {
    if (!previous) {
      parent.appendChild(child);
      continue;
    }
    const next = previous.nextSibling;
    if (!previous.isEqualNode(child)) {
      if (
        previous instanceof HTMLElement &&
        child instanceof HTMLElement &&
        previous.tagName === child.tagName &&
        !previous.hasAttributes() &&
        !child.hasAttributes() &&
        child.tagName !== "SPAN"
      ) {
        updateConversationMessage(previous, child);
      } else {
        parent.replaceChild(child, previous);
      }
    }
    previous = next;
  }
  while (previous) {
    const next = previous.nextSibling;
    parent.removeChild(previous);
    previous = next;
  }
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

function tokensContent(tokens: Token[], files?: ConversationFileLinks): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const append = (tag: string, children: Token[]) => {
    const element = document.createElement(tag);
    element.append(tokensContent(children, files));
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
        fragment.append(
          token.tokens ? tokensContent(token.tokens, files) : linkify(token.text, files),
        );
        break;
      case "html":
      case "escape":
        fragment.append(document.createTextNode(token.text));
        break;
      case "codespan": {
        const code = document.createElement("code");
        code.append(linkify(token.text, files, "inline"));
        fragment.append(code);
        break;
      }
      case "code": {
        const code = document.createElement("code");
        code.append(linkify(token.text, undefined, "block"));
        const pre = document.createElement("pre");
        pre.append(code);
        fragment.append(pre);
        break;
      }
      case "link": {
        const target = markdownTarget(token.href);
        const label = tokensContent(token.tokens);
        for (const nested of label.querySelectorAll("a")) nested.replaceWith(...nested.childNodes);
        if (!target) {
          let href = token.href;
          try {
            href = decodeURIComponent(href);
          } catch {
            // Use the literal filename when it contains an unescaped percent.
          }
          fragment.append(files?.reference(href, label) ?? label);
          break;
        }
        fragment.append(conversationLink(label, token.href, target));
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
          li.append(tokensContent(item.tokens, files));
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
            el.append(tokensContent(cell.tokens, files));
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

interface Block {
  key: string;
  nodes: ChildNode[];
  items?: Block[];
}

const rendered = new WeakMap<Node, Block[]>();

function syncNodes(parent: Node, nodes: readonly ChildNode[]): void {
  let next = parent.firstChild;
  for (const node of nodes) {
    if (node !== next) parent.insertBefore(node, next);
    next = node.nextSibling;
  }
  while (next) {
    const stale = next;
    next = next.nextSibling;
    parent.removeChild(stale);
  }
}

function sameShell(a: Node, b: Node): a is HTMLElement {
  if (!(a instanceof HTMLElement) || !(b instanceof HTMLElement) || a.tagName !== b.tagName)
    return false;
  if (a.attributes.length !== b.attributes.length) return false;
  for (const { name, value } of b.attributes) if (a.getAttribute(name) !== value) return false;
  return true;
}

function listItem(
  item: Tokens.ListItem,
  previous: Block | undefined,
  files?: ConversationFileLinks,
) {
  if (previous?.key === item.raw) return previous;
  const li = document.createElement("li");
  li.append(tokensContent(item.tokens, files));
  if (previous && sameShell(previous.nodes[0], li)) {
    updateConversationMessage(previous.nodes[0], li);
    return { key: item.raw, nodes: previous.nodes };
  }
  return { key: item.raw, nodes: [li] };
}

function block(token: Token, previous: Block | undefined, files?: ConversationFileLinks): Block {
  if (previous?.key === token.raw) return previous;
  if (token.type === "list") {
    const list = token as Tokens.List;
    const tag = list.ordered ? "OL" : "UL";
    const reuse = previous?.items && previous.nodes[0] instanceof HTMLElement;
    const el =
      reuse && (previous.nodes[0] as HTMLElement).tagName === tag
        ? (previous.nodes[0] as HTMLElement)
        : document.createElement(tag);
    if (el instanceof HTMLOListElement && typeof list.start === "number") el.start = list.start;
    const old = el === previous?.nodes[0] ? previous.items : undefined;
    const items = list.items.map((item, i) => listItem(item, old?.[i], files));
    syncNodes(
      el,
      items.flatMap((item) => item.nodes),
    );
    return { key: token.raw, nodes: [el], items };
  }
  const nodes = [...tokensContent([token], files).childNodes];
  if (
    previous?.nodes.length === 1 &&
    nodes.length === 1 &&
    sameShell(previous.nodes[0], nodes[0])
  ) {
    updateConversationMessage(previous.nodes[0], nodes[0]);
    return { key: token.raw, nodes: previous.nodes };
  }
  return { key: token.raw, nodes };
}

export function renderMarkdown(
  parent: HTMLElement,
  text: string,
  files?: ConversationFileLinks,
): void {
  const tokens = marked
    .lexer(terminalTables(text), { gfm: true })
    .filter((token) => token.type !== "space");
  const previous = rendered
    .get(parent)
    ?.map((entry) => (entry.nodes.every((node) => node.parentNode === parent) ? entry : undefined));
  const blocks = tokens.map((token, i) => block(token, previous?.[i], files));
  syncNodes(
    parent,
    blocks.flatMap((entry) => entry.nodes),
  );
  rendered.set(parent, blocks);
}

export function renderConversationText(
  text: string,
  markdown = false,
  files?: ConversationFileLinks,
): DocumentFragment {
  if (!markdown) return linkify(text, files);
  return tokensContent(marked.lexer(terminalTables(text), { gfm: true }), files);
}
