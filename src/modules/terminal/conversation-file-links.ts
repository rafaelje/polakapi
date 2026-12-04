import { invoke } from "../../shared/tauri/invoke";
import { openLinkTarget } from "./terminal-links";

interface FileLink {
  path: string;
  href: string;
}

const LOCATION = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i;
const FILE_WORD =
  /(?:^|[\s("'[\x60=])([.\p{L}\p{N}_@+/\\-]+(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)(?=$|[\s.,;:!?)}\]"'\x60])/gu;

function relativePath(text: string): string | null {
  const path = text.replace(LOCATION, "").replace(/\\/g, "/");
  if (!path || path.length > 4096 || /^(?:\/|~)|[:?#\r\n\t]/.test(path)) return null;
  return path.split("/").includes("..") ? null : path;
}

function looksLikeFile(path: string): boolean {
  return (
    path.includes("/") ||
    /\.[\p{L}_][\p{L}\p{N}_-]*$/u.test(path) ||
    /^(?:Dockerfile|Makefile|README|LICENSE|CHANGELOG)$/i.test(path)
  );
}

const MISS_TTL_MS = 5000;

function asNode(label: Node | string): Node {
  return typeof label === "string" ? document.createTextNode(label) : label;
}

export class ConversationFileLinks {
  private pending = new Map<string, ((file?: FileLink) => void)[]>();
  private readonly found = new Map<string, FileLink>();
  private readonly missed = new Map<string, number>();

  constructor(private readonly ptyId: string) {}

  reference(target: string, label: Node | string, fallback?: () => Node): Node {
    const path = relativePath(target);
    if (!path) return asNode(label);
    const known = this.found.get(path);
    if (known) return fileLink(known, asNode(label));
    if ((this.missed.get(path) ?? 0) > Date.now()) return fallback ? fallback() : asNode(label);
    const holder = document.createElement("span");
    holder.append(label);
    if (!this.pending.size) queueMicrotask(() => void this.resolve());
    const listeners = this.pending.get(path) ?? [];
    listeners.push((file) => {
      if (!file) {
        if (fallback) holder.replaceWith(fallback());
        else holder.replaceWith(...holder.childNodes);
        return;
      }
      const link = fileLink(file, document.createDocumentFragment());
      link.append(...holder.childNodes);
      holder.replaceWith(link);
    });
    this.pending.set(path, listeners);
    return holder;
  }

  locate(target: string): Promise<string | null> {
    const path = relativePath(target);
    if (!path) return Promise.resolve(null);
    const known = this.found.get(path);
    if (known) return Promise.resolve(known.path);
    if ((this.missed.get(path) ?? 0) > Date.now()) return Promise.resolve(null);
    if (!this.pending.size) queueMicrotask(() => void this.resolve());
    return new Promise((done) => {
      const listeners = this.pending.get(path) ?? [];
      listeners.push((file) => done(file?.path ?? null));
      this.pending.set(path, listeners);
    });
  }

  text(text: string, inlineCode = false): Node {
    if (
      inlineCode &&
      /[ ()[\]]/.test(text) &&
      looksLikeFile(text) &&
      /^[.\p{L}\p{N}_@+ ()[\]/\\-]+$/u.test(text)
    )
      return this.reference(text, text, () => this.text(text));

    const content = document.createDocumentFragment();
    let offset = 0;
    for (const match of text.matchAll(FILE_WORD)) {
      const name = match[1].replace(/\.+$/, "");
      const path = relativePath(name);
      if (!path || !looksLikeFile(path)) continue;
      const start = match.index + match[0].length - match[1].length;
      content.append(text.slice(offset, start), this.reference(name, name));
      offset = start + name.length;
    }
    content.append(text.slice(offset));
    return content;
  }

  private async resolve(): Promise<void> {
    const pending = this.pending;
    this.pending = new Map();
    const names = [...pending.keys()];
    const batches: string[][] = [];
    for (let i = 0; i < names.length; i += 128) batches.push(names.slice(i, i + 128));
    await Promise.all(
      batches.map(async (paths) => {
        const files = await invoke<Record<string, FileLink>>(
          "conversation_file_links",
          { ptyId: this.ptyId, paths },
          { toastOnError: false },
        ).catch(() => null);
        for (const name of paths) {
          const file = typeof files?.[name]?.path === "string" ? files[name] : undefined;
          if (file) this.found.set(name, file);
          else if (files) this.missed.set(name, Date.now() + MISS_TTL_MS);
          for (const notify of pending.get(name) ?? []) notify(file);
        }
      }),
    );
  }
}

function fileLink(file: FileLink, content: Node): HTMLAnchorElement {
  const link = document.createElement("a");
  link.href = file.href;
  link.title = file.path;
  link.onclick = (event) => {
    event.preventDefault();
    void openLinkTarget({ kind: "path", path: file.path }).catch(console.error);
  };
  link.append(content);
  return link;
}
