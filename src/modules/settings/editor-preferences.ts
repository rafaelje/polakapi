import { load } from "@tauri-apps/plugin-store";

/** "" lets the backend probe its fallback order (agy-ide → code). */
export type EditorCommand = "" | "agy-ide" | "code" | "cursor" | "zed" | "subl" | "idea" | "nova";

export const EDITOR_OPTIONS: ReadonlyArray<readonly [EditorCommand, string]> = [
  ["", "Automatic (Antigravity, then VS Code)"],
  ["agy-ide", "Antigravity"],
  ["code", "VS Code"],
  ["cursor", "Cursor"],
  ["zed", "Zed"],
  ["subl", "Sublime Text"],
  ["idea", "IntelliJ IDEA"],
  ["nova", "Nova"],
];

export function normalizeEditor(value: unknown): EditorCommand {
  if (value === "zeditor") return "zed";
  return EDITOR_OPTIONS.some(([command]) => command === value) ? (value as EditorCommand) : "";
}

const store = () => load("editor.json", { autoSave: false, defaults: {} });

export async function loadEditor(): Promise<EditorCommand> {
  return normalizeEditor(await (await store()).get("editor"));
}

export async function saveEditor(editor: EditorCommand): Promise<void> {
  const db = await store();
  await db.set("editor", editor);
  await db.save();
}

/** The saved editor, or undefined for automatic or when the store is unreadable. */
export async function preferredEditor(): Promise<string | undefined> {
  try {
    return (await loadEditor()) || undefined;
  } catch {
    return undefined;
  }
}
