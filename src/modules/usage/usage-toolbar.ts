import { cliLogo } from "../../shared/cli-logos";
import { invoke } from "../../shared/tauri/invoke";
import {
  loadUsageVisibility,
  normalizeUsageVisibility,
  watchUsageVisibility,
  USAGE_PROVIDERS,
  type UsageVisibility,
} from "../settings/usage-preferences";
import { loadLayout } from "../../shared/persistence/store";
import { claudePlan, type ClaudePlanTier, type CodexRateWindow, type UsageReport } from "./types";

// Brand-marked chips pinned to the toolbar (Claude, Codex, Cursor, Antigravity):
// brand logo + a thin progress bar + inline text "58% 5h · 41% wk". Reads
// the same `usage_summary` command as the panel and polls every REFRESH_MS
// while the window is visible. Clicking a chip triggers an on-demand
// refresh (single call, every chip updates).

const REFRESH_MS = 60_000;

export interface UsageToolbarOptions {
  host: HTMLElement;
}

export interface UsageToolbarHandle {
  refresh(): Promise<void>;
  dispose(): void;
}

interface ChipState {
  /** 0..100. Drives the bar and comes first in the label. */
  session: number | null;
  /** 0..100. Second half of the label. When null the unit is omitted. */
  weekly: number | null;
  /** How much of the label to render (both stats, or weekly only). */
  layout: "session-and-weekly" | "weekly-only";
  /** Unit label for the weekly slot; defaults to "wk". */
  weeklyUnit?: string;
}

interface ChipHandle {
  root: HTMLButtonElement;
  fill: HTMLElement;
  text: HTMLElement;
  setState(state: ChipState, tooltip: string): void;
}

export function mountUsageToolbar(opts: UsageToolbarOptions): UsageToolbarHandle {
  const { host } = opts;
  host.replaceChildren();
  host.classList.add("usage-indicators");

  let disposed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let lastReport: UsageReport | null = null;
  // The Claude fallback (no OAuth) shows the local 5h block as a percentage
  // of the plan cap. Keep the persisted tier in sync so the chip and panel
  // agree — otherwise a Max 20× user would see 100% on the chip while the
  // panel reports 5% for the same block.
  let planTier: ClaudePlanTier = "pro";
  void loadLayout().then((layout) => {
    if (disposed) return;
    if (layout.claudePlanTier) {
      planTier = layout.claudePlanTier;
      if (lastReport) render(chips(), lastReport, planTier);
    }
  });

  const load = async (): Promise<void> => {
    if (disposed || inFlight) return;
    inFlight = true;
    setBusy(true);
    try {
      const report = await invoke<UsageReport>("usage_summary", undefined, {
        toastOnError: false,
      });
      if (disposed) return;
      lastReport = report;
      render(chips(), report, planTier);
    } catch {
      // Network hiccups shouldn't disturb the toolbar — next tick retries.
    } finally {
      inFlight = false;
      setBusy(false);
    }
  };

  // The chips call load() on click. A pulsing dimmer during the fetch gives
  // the click a visible effect even when the numbers don't change.
  const setBusy = (busy: boolean): void => {
    claude.root.classList.toggle("usage-chip-busy", busy);
    codex.root.classList.toggle("usage-chip-busy", busy);
    cursor.root.classList.toggle("usage-chip-busy", busy);
    agy.root.classList.toggle("usage-chip-busy", busy);
  };

  const onChipClick = (): void => {
    void load();
  };
  const claude = createChip(host, "claude", onChipClick);
  const codex = createChip(host, "codex", onChipClick);
  const cursor = createChip(host, "cursor", onChipClick);
  const agy = createChip(host, "agy", onChipClick);
  const chips = (): Chips => ({ claude, codex, cursor, agy });

  let unlistenVisibility: (() => void) | undefined;
  let visibilityChanged = false;
  const applyVisibility = (visibility: UsageVisibility): void => {
    for (const [id] of USAGE_PROVIDERS) {
      chips()[id].root.hidden = !visibility[id];
    }
    host.hidden = !Object.values(visibility).some(Boolean);
  };
  for (const [id] of USAGE_PROVIDERS) chips()[id].root.hidden = true;
  void watchUsageVisibility((visibility) => {
    if (disposed) return;
    visibilityChanged = true;
    applyVisibility(visibility);
  })
    .then(async (unlisten) => {
      if (disposed) {
        unlisten();
        return;
      }
      unlistenVisibility = unlisten;
      try {
        const visibility = await loadUsageVisibility();
        if (!disposed && !visibilityChanged) applyVisibility(visibility);
      } catch {
        if (!disposed && !visibilityChanged) applyVisibility(normalizeUsageVisibility(null));
      }
    })
    .catch(async () => {
      const visibility = await loadUsageVisibility().catch(() => normalizeUsageVisibility(null));
      if (!disposed && !visibilityChanged) applyVisibility(visibility);
    });

  const startTimer = (): void => {
    if (timer !== null) return;
    timer = setInterval(() => {
      if (!document.hidden) void load();
    }, REFRESH_MS);
  };

  const onVisibilityChange = (): void => {
    if (!document.hidden) void load();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  void load();
  startTimer();

  return {
    refresh: () => load(),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unlistenVisibility?.();
      host.replaceChildren();
    },
  };
}

function createChip(
  host: HTMLElement,
  provider: "claude" | "codex" | "cursor" | "agy",
  onClick: () => void,
): ChipHandle {
  const root = document.createElement("button");
  root.type = "button";
  root.className = `usage-chip usage-chip-${provider}`;
  root.title = "Click to refresh usage";
  root.setAttribute("aria-label", `${provider} usage — click to refresh`);
  root.addEventListener("click", onClick);

  const iconWrap = document.createElement("span");
  iconWrap.className = "usage-chip-icon";
  const logo = cliLogo(provider);
  if (logo) iconWrap.append(logo);

  const bar = document.createElement("span");
  bar.className = "usage-chip-bar";
  const fill = document.createElement("span");
  fill.className = "usage-chip-bar-fill";
  fill.style.width = "0%";
  bar.append(fill);

  const text = document.createElement("span");
  text.className = "usage-chip-text";
  text.textContent = "—";

  root.append(iconWrap, bar, text);
  host.append(root);

  const setState = (state: ChipState, tooltip: string): void => {
    root.title = tooltip;
    const session = clampPercent(state.session);
    const weekly = clampPercent(state.weekly);
    // The bar always tracks the "primary" metric for the chip: the session
    // window when both are shown, or the weekly window when it's the only
    // one on display.
    const primary = state.layout === "weekly-only" ? weekly : session;
    fill.style.width = primary === null ? "0%" : `${primary}%`;
    const critical = (session ?? 0) >= 90 || (weekly ?? 0) >= 90;
    const warning = !critical && ((session ?? 0) >= 75 || (weekly ?? 0) >= 75);
    root.classList.toggle("usage-chip-critical", critical);
    root.classList.toggle("usage-chip-warning", warning);
    text.replaceChildren();
    const weeklyUnit = state.weeklyUnit ?? "wk";
    if (state.layout === "weekly-only") {
      text.append(percentSpan(weekly, weeklyUnit));
    } else {
      text.append(percentSpan(session, "5h"));
      text.append(document.createTextNode(" · "));
      text.append(percentSpan(weekly, weeklyUnit));
    }
  };

  return { root, fill, text, setState };
}

function percentSpan(percent: number | null, unit: string): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "usage-chip-metric";
  const value = document.createElement("span");
  value.className = "usage-chip-metric-value";
  value.textContent = percent === null ? "—" : `${Math.round(percent)}%`;
  const label = document.createElement("em");
  label.className = "usage-chip-metric-unit";
  label.textContent = unit;
  wrap.append(value, document.createTextNode(" "), label);
  return wrap;
}

interface Chips {
  claude: ChipHandle;
  codex: ChipHandle;
  cursor: ChipHandle;
  agy: ChipHandle;
}

function render(chips: Chips, report: UsageReport, planTier: ClaudePlanTier): void {
  const picks: [ChipHandle, Pick][] = [
    [chips.claude, pickClaude(report, planTier)],
    [chips.codex, pickCodex(report)],
    [chips.cursor, pickCursor(report)],
    [chips.agy, pickAntigravity(report)],
  ];
  for (const [chip, pick] of picks) chip.setState(pick.state, pick.tooltip);
}

interface Pick {
  state: ChipState;
  tooltip: string;
}

function pickClaude(report: UsageReport, planTier: ClaudePlanTier): Pick {
  const auth = report.claudeAuthoritative;
  if (auth) {
    const session = auth.session?.usedPercent ?? null;
    const weekly = auth.weekly?.usedPercent ?? null;
    const suffix = auth.session?.resetsAt
      ? resetSuffix(auth.session.resetsAt, report.nowSeconds)
      : null;
    return {
      state: { session, weekly, layout: "session-and-weekly" },
      tooltip:
        `Claude · 5h ${fmt(session)} · weekly ${fmt(weekly)}` + (suffix ? ` · ${suffix}` : ""),
    };
  }
  const block = report.claudeBlock;
  if (!block) {
    return {
      state: { session: null, weekly: null, layout: "session-and-weekly" },
      tooltip: "Claude — no session data yet",
    };
  }
  const plan = claudePlan(planTier);
  const cap = plan.blockTokenCap;
  const percent = cap > 0 ? Math.min(100, (block.tokens.total / cap) * 100) : 0;
  return {
    state: { session: percent, weekly: null, layout: "session-and-weekly" },
    tooltip:
      `Claude · 5h ${fmt(percent)} (${plan.label} approx.) · ` +
      resetSuffix(block.endsAt, report.nowSeconds),
  };
}

function pickCodex(report: UsageReport): Pick {
  const limits = report.codexLimits;
  if (!limits) {
    return {
      state: { session: null, weekly: null, layout: "weekly-only" },
      tooltip: "Codex — no rate-limit data yet",
    };
  }
  const weekly = pickWindow(limits.primary, limits.secondary, 60 * 24 * 7);
  const weeklyPct = weekly?.usedPercent ?? null;
  const suffix = weekly?.resetsAt ? resetSuffix(weekly.resetsAt, report.nowSeconds) : null;
  return {
    state: { session: null, weekly: weeklyPct, layout: "weekly-only" },
    tooltip: `Codex · weekly ${fmt(weeklyPct)}` + (suffix ? ` · ${suffix}` : ""),
  };
}

function pickCursor(report: UsageReport): Pick {
  const plan = report.cursorSummary?.plan;
  if (!plan) {
    return {
      state: { session: null, weekly: null, layout: "weekly-only", weeklyUnit: "mo" },
      tooltip: "Cursor — no plan data yet",
    };
  }
  const suffix = plan.resetsAt ? resetSuffix(plan.resetsAt, report.nowSeconds) : null;
  return {
    state: {
      session: null,
      weekly: plan.usedPercent,
      layout: "weekly-only",
      weeklyUnit: "mo",
    },
    tooltip: `Cursor · plan ${fmt(plan.usedPercent)}` + (suffix ? ` · ${suffix}` : ""),
  };
}

function pickAntigravity(report: UsageReport): Pick {
  const summary = report.antigravitySummary;
  const windows = summary?.available ? summary.windows : [];
  const topWindow = (kind: string) => {
    const candidates = windows.filter(
      (window) => window.kind === kind && window.usedPercent !== null,
    );
    if (!candidates.length) return null;
    return candidates.reduce((best, current) =>
      current.usedPercent! > best.usedPercent! ? current : best,
    );
  };
  const sessionWin = topWindow("5h");
  const weeklyWin = topWindow("weekly");
  const session = sessionWin?.usedPercent ?? null;
  const weekly = weeklyWin?.usedPercent ?? null;
  const resetAt = sessionWin?.resetsAt ?? weeklyWin?.resetsAt ?? null;
  const suffix = resetAt ? resetSuffix(resetAt, report.nowSeconds) : null;
  return {
    state: { session, weekly, layout: "session-and-weekly" },
    tooltip: summary?.available
      ? `Antigravity · most used quota · 5h ${fmt(session)} · weekly ${fmt(weekly)}` +
        (suffix ? ` · ${suffix}` : "")
      : `Antigravity — ${summary?.message ?? "run agy and sign in to view quota"}`,
  };
}

function pickWindow(
  primary: CodexRateWindow | null,
  secondary: CodexRateWindow | null,
  targetMinutes: number,
): CodexRateWindow | null {
  const candidates = [primary, secondary].filter(
    (w): w is CodexRateWindow => w !== null && w.windowMinutes !== null,
  );
  if (candidates.length === 0) return null;
  return candidates.reduce((best, current) => {
    const bestDelta = Math.abs((best.windowMinutes ?? 0) - targetMinutes);
    const currentDelta = Math.abs((current.windowMinutes ?? 0) - targetMinutes);
    return currentDelta < bestDelta ? current : best;
  });
}

function fmt(percent: number | null): string {
  return percent === null ? "—" : `${percent.toFixed(1)}%`;
}

function resetSuffix(resetsAt: number, now: number): string {
  const remaining = resetsAt - now;
  if (remaining <= 0) return "resets any moment";
  return `resets in ${formatDuration(remaining)}`;
}

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(s / 86_400);
  if (days >= 2) return `${days}d`;
  const hours = Math.floor(s / 3_600);
  if (hours >= 2) return `${hours}h ${Math.floor((s % 3_600) / 60)}m`;
  const minutes = Math.floor(s / 60);
  if (minutes >= 1) return `${minutes}m`;
  return `${s}s`;
}

function clampPercent(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}
