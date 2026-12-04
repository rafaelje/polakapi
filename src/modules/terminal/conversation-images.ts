import { invoke } from "../../shared/tauri/invoke";
import type { ConversationImage } from "./conversation-content";
import { diagramSvg } from "./conversation-diagram";
import { findAbsolutePaths } from "./terminal-links";

const EXTENSION = "png|jpe?g|gif|webp|bmp|tiff?|svg";
const MARKER = new RegExp(`\\[Image: source: ([^\\]\\n]+?\\.(?:${EXTENSION}))\\]`, "gi");
const PREVIEWABLE = `${EXTENSION}|html?`;
const PREVIEW_FILE = new RegExp(`\\.(?:${PREVIEWABLE})$`, "i");
const HTML_FILE = /\.html?$/i;
const RELATIVE_IMAGE = new RegExp(
  `(?:^|[\\s("'\`[])((?:\\.\\/)?[\\w@+-][\\w.@+-]*(?:\\/[\\w.@+-]+)*\\.(?:${PREVIEWABLE}))(?=$|[\\s.,;:!?)\\]"'\`])`,
  "gim",
);
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/])/;
const TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
};
const LIMIT = 48;
export const PREVIEW_EVENT = "conversation-image-preview";

interface Entry {
  url?: string;
  failed?: boolean;
  ready: Promise<string | null>;
}
const loaded = new Map<string, Entry>();

export function splitImages(text: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  const rest = text.replace(MARKER, (_, path: string) => {
    const trimmed = path.trim();
    if (!paths.includes(trimmed)) paths.push(trimmed);
    return "";
  });
  if (!paths.length) return { text, paths };
  return { text: rest.replace(/\n{3,}/g, "\n\n").trim(), paths };
}

export function mentionedImages(text: string): string[] {
  const paths = new Set<string>();
  for (const line of text.split("\n")) {
    for (const match of findAbsolutePaths(line))
      if (PREVIEW_FILE.test(match.text)) paths.add(match.text);
    for (const match of line.matchAll(RELATIVE_IMAGE)) paths.add(match[1]);
  }
  return [...paths];
}

function loadDiagram(path: string): Promise<string | null> {
  return invoke<string>("read_preview_html", { path }, { toastOnError: false }).then(
    (html) => {
      const svg = diagramSvg(html);
      return svg ? "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg) : null;
    },
    () => null,
  );
}

function load(path: string): Entry {
  const known = loaded.get(path);
  if (known) {
    loaded.delete(path);
    loaded.set(path, known);
    return known;
  }
  const extension = /\.(\w+)$/.exec(path)?.[1]?.toLowerCase() ?? "png";
  const entry: Entry = {
    ready: invoke<ArrayBuffer>("read_dropped_image", { path }, { toastOnError: false }).then(
      (bytes) => {
        entry.url = URL.createObjectURL(
          new Blob([bytes], { type: TYPES[extension] ?? "image/" + extension }),
        );
        return entry.url;
      },
      () => {
        entry.failed = true;
        return null;
      },
    ),
  };
  loaded.set(path, entry);
  if (loaded.size > LIMIT) {
    const [oldest, stale] = loaded.entries().next().value as [string, Entry];
    loaded.delete(oldest);
    if (stale.url) URL.revokeObjectURL(stale.url);
  }
  return entry;
}

export interface ImageSource {
  path: string;
  mentioned?: boolean;
}

type Locate = (path: string) => Promise<string | null>;

function shot(source: ImageSource, locate?: Locate): HTMLElement {
  const name = source.path.split(/[\\/]/).pop() || "Image";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "conversation-shot";
  button.title = source.path;
  button.setAttribute("aria-label", "View " + name);
  const img = document.createElement("img");
  img.alt = name;
  img.decoding = "async";
  button.append(img);
  if (source.mentioned) {
    const caption = document.createElement("span");
    caption.className = "conversation-shot-name";
    caption.textContent = name;
    button.append(caption);
  }
  let path = source.path;
  const show = (url: string | null) => {
    button.classList.remove("is-loading");
    if (!url) {
      const strip = button.parentElement;
      if (source.mentioned) {
        button.remove();
        if (strip && !strip.childElementCount) strip.hidden = true;
        return;
      }
      button.classList.add("is-missing");
      button.disabled = true;
      button.setAttribute("aria-label", name + " is no longer available");
      img.remove();
      const label = document.createElement("span");
      label.textContent = name + " is no longer available";
      button.append(label);
      return;
    }
    button.title = path;
    img.src = url;
  };
  if (HTML_FILE.test(path)) button.classList.add("is-diagram");
  const known = ABSOLUTE.test(path) && !HTML_FILE.test(path) ? loaded.get(path) : undefined;
  if (known?.url) show(known.url);
  else if (known?.failed) show(null);
  else {
    button.classList.add(source.mentioned ? "is-pending" : "is-loading");
    const located = ABSOLUTE.test(path) ? Promise.resolve(path) : (locate?.(path) ?? null);
    void Promise.resolve(located)
      .then((found) => {
        if (!found || !PREVIEW_FILE.test(found)) return null;
        path = found;
        return HTML_FILE.test(found) ? loadDiagram(found) : load(found).ready;
      })
      .then((url) => {
        button.classList.remove("is-pending");
        show(url);
      });
  }
  button.addEventListener("click", () => {
    if (!img.src) return;
    const image: ConversationImage = { name, url: img.src, path };
    button.dispatchEvent(new CustomEvent(PREVIEW_EVENT, { bubbles: true, detail: image }));
  });
  return button;
}

export function imageStrip(sources: readonly ImageSource[], locate?: Locate): HTMLElement {
  const strip = document.createElement("div");
  strip.className = "conversation-shots";
  strip.dataset.paths = sources.map((source) => source.path).join("\n");
  strip.append(...sources.map((source) => shot(source, locate)));
  return strip;
}

const messageStrips = new WeakMap<HTMLElement, HTMLElement>();

export function appendMessageImages(
  message: HTMLElement,
  text: string,
  markers: readonly string[],
  attached: ReadonlyMap<string, unknown>,
  locate: Locate,
): void {
  const sources: ImageSource[] = markers.map((path) => ({ path }));
  const marked = new Set(markers);
  for (const path of mentionedImages(text))
    if (!marked.has(path) && !attached.has(path)) sources.push({ path, mentioned: true });
  if (!sources.length) return;
  const key = sources.map((source) => source.path).join("\n");
  const known = messageStrips.get(message);
  const strip = known?.dataset.paths === key ? known : imageStrip(sources, locate);
  messageStrips.set(message, strip);
  message.append(strip);
}
