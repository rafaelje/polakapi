import { load } from "@tauri-apps/plugin-store";
import { emit, listen } from "@tauri-apps/api/event";

export type ConversationFont = "system" | "rounded" | "serif" | "mono" | "custom";

export interface ConversationAppearance {
  font: ConversationFont;
  customFont: string;
  size: number;
}

export const FONT_SIZE = { min: 11, max: 22, base: 14 } as const;

export const FONT_OPTIONS: ReadonlyArray<readonly [ConversationFont, string]> = [
  ["system", "System"],
  ["rounded", "Rounded"],
  ["serif", "Serif"],
  ["mono", "Monospace"],
  ["custom", "Other installed font…"],
];

const STACKS: Record<Exclude<ConversationFont, "custom">, string> = {
  system: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  rounded: 'ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, sans-serif',
  serif: 'ui-serif, "New York", Charter, Georgia, serif',
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

export const defaultAppearance: ConversationAppearance = {
  font: "system",
  customFont: "",
  size: FONT_SIZE.base,
};

const EVENT = "conversation-appearance";
const store = () => load("appearance.json", { autoSave: false, defaults: {} });

function cleanFontName(value: string): string {
  return value
    .replace(/["'\\;{}<>]/g, "")
    .trim()
    .slice(0, 80);
}

export function normalizeAppearance(value: unknown): ConversationAppearance {
  const p = (value && typeof value === "object" ? value : {}) as Partial<ConversationAppearance>;
  const size = Number(p.size);
  return {
    font: FONT_OPTIONS.some(([id]) => id === p.font) ? p.font! : defaultAppearance.font,
    customFont: typeof p.customFont === "string" ? cleanFontName(p.customFont) : "",
    size: Number.isFinite(size)
      ? Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, Math.round(size)))
      : FONT_SIZE.base,
  };
}

export function fontStack(appearance: ConversationAppearance): string {
  if (appearance.font !== "custom") return STACKS[appearance.font];
  const name = cleanFontName(appearance.customFont);
  return name ? `"${name}", ${STACKS.system}` : STACKS.system;
}

export function applyAppearance(
  appearance: ConversationAppearance,
  root: HTMLElement = document.documentElement,
): void {
  root.style.setProperty("--conversation-font", fontStack(appearance));
  root.style.setProperty("--conversation-scale", String(appearance.size / FONT_SIZE.base));
}

export async function loadAppearance(): Promise<ConversationAppearance> {
  return normalizeAppearance(await (await store()).get("conversation"));
}

export async function saveAppearance(appearance: ConversationAppearance): Promise<void> {
  const db = await store();
  await db.set("conversation", appearance);
  await db.save();
  await emit(EVENT, appearance);
}

let started = false;

export function followAppearance(): void {
  if (started) return;
  started = true;
  void loadAppearance()
    .then((appearance) => applyAppearance(appearance))
    .catch(() => {
      /* The defaults in the stylesheet stay in effect. */
    });
  void listen(EVENT, (event) => applyAppearance(normalizeAppearance(event.payload))).catch(() => {
    /* Changes apply after the next launch when events are unavailable. */
  });
}
