import { setCliLabel } from "../../shared/cli-logos";
import { settingsRow, settingsToggle } from "./controls";
import { loadUsageVisibility, saveUsageVisibility, USAGE_PROVIDERS } from "./usage-preferences";

export async function mountUsageSection(
  group: HTMLElement,
  onError: (message: string) => void,
  onSaved: () => void,
): Promise<void> {
  let visibility = await loadUsageVisibility();
  const toggles: HTMLInputElement[] = [];
  for (const [id, label] of USAGE_PROVIDERS) {
    const controls = settingsRow(group, label, `Show ${label} usage in the top toolbar.`);
    setCliLabel(controls.parentElement!.querySelector("h3")!, id, label);
    const toggle = settingsToggle(`${label} usage counter`, visibility[id], () => {
      const next = { ...visibility, [id]: toggle.checked };
      for (const control of toggles) control.disabled = true;
      void saveUsageVisibility(next)
        .then(
          () => {
            visibility = next;
            onSaved();
          },
          () => {
            toggle.checked = visibility[id];
            onError("Could not save usage counters. Try changing the setting again.");
          },
        )
        .finally(() => {
          for (const control of toggles) control.disabled = false;
        });
    });
    toggles.push(toggle);
    controls.append(toggle);
  }
}
