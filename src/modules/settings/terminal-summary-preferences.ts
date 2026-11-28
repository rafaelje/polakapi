import { load } from "@tauri-apps/plugin-store";
import { emit, listen } from "@tauri-apps/api/event";

// Whether the workspaces sidebar asks Claude Haiku for a one-line summary of
// each open terminal. Read by the main window, edited in Settings → App.

const EVENT = "terminal-summary-preferences";

export function normalizeSummariesEnabled(value: unknown): boolean {
  return typeof value === "boolean" ? value : true;
}

const store = () => load("terminal-summaries.json", { autoSave: false, defaults: {} });

export async function loadSummariesEnabled(): Promise<boolean> {
  try {
    return normalizeSummariesEnabled(await (await store()).get("enabled"));
  } catch {
    return true;
  }
}

export async function saveSummariesEnabled(enabled: boolean): Promise<void> {
  const db = await store();
  await db.set("enabled", enabled);
  await db.save();
  await emit(EVENT, enabled);
}

export function watchSummariesEnabled(onChange: (enabled: boolean) => void): Promise<() => void> {
  return listen(EVENT, (event) => onChange(normalizeSummariesEnabled(event.payload)));
}
