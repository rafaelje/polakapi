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
  const previous = await db.get("visibility");
  await db.set("visibility", value);
  try {
    await db.save();
  } catch (error) {
    try {
      await db.reload({ ignoreDefaults: true });
    } catch {
      await (
        previous === undefined ? db.delete("visibility") : db.set("visibility", previous)
      ).catch(() => undefined);
    }
    throw error;
  }
  await emit(EVENT, value).catch(() => undefined);
}

export function watchUsageVisibility(
  onChange: (value: UsageVisibility) => void,
): Promise<() => void> {
  return listen(EVENT, (event) => onChange(normalizeUsageVisibility(event.payload)));
}
