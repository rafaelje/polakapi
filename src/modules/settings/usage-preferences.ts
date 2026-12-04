import { emit, listen } from "@tauri-apps/api/event";
import { load } from "@tauri-apps/plugin-store";

export const USAGE_PROVIDERS = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["cursor", "Cursor"],
  ["agy", "Antigravity"],
] as const;

export type UsageProvider = (typeof USAGE_PROVIDERS)[number][0];
export type UsageVisibility = Record<UsageProvider, boolean>;

const EVENT = "usage-visibility-changed";
const store = () => load("usage-preferences.json", { autoSave: false, defaults: {} });

export function normalizeUsageVisibility(value: unknown): UsageVisibility {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return Object.fromEntries(
    USAGE_PROVIDERS.map(([id]) => [id, typeof raw[id] === "boolean" ? raw[id] : true]),
  ) as UsageVisibility;
}

export async function loadUsageVisibility(): Promise<UsageVisibility> {
  return normalizeUsageVisibility(await (await store()).get("visibility"));
}

export async function saveUsageVisibility(value: UsageVisibility): Promise<void> {
  const db = await store();
  await db.set("visibility", value);
  await db.save();
  await emit(EVENT, value);
}

export function watchUsageVisibility(
  onChange: (value: UsageVisibility) => void,
): Promise<() => void> {
  return listen(EVENT, (event) => onChange(normalizeUsageVisibility(event.payload)));
}
