import { invoke } from "../../shared/tauri/invoke";
import { loadLayout } from "../../shared/persistence/store";
import { claudePlan, type ClaudePlanTier, type CodexRateWindow, type UsageReport } from "./types";

// Brand-marked chips pinned to the toolbar (Claude, Codex, Cursor, Gemini):
// brand glyph + a thin progress bar + inline text "58% 5h · 41% wk". Reads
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
    gemini.root.classList.toggle("usage-chip-busy", busy);
  };

  const onChipClick = (): void => {
    void load();
  };
  const claude = createChip(host, "claude", claudeGlyphSvg(), onChipClick);
  const codex = createChip(host, "codex", codexGlyphSvg(), onChipClick);
  const cursor = createChip(host, "cursor", cursorGlyphSvg(), onChipClick);
  const gemini = createChip(host, "gemini", geminiGlyphSvg(), onChipClick);
  const chips = (): Chips => ({ claude, codex, cursor, gemini });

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
      host.replaceChildren();
    },
  };
}

function createChip(
  host: HTMLElement,
  provider: "claude" | "codex" | "cursor" | "gemini",
  glyph: SVGSVGElement,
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
  iconWrap.append(glyph);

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
  gemini: ChipHandle;
}

function render(chips: Chips, report: UsageReport, planTier: ClaudePlanTier): void {
  const picks: [ChipHandle, Pick][] = [
    [chips.claude, pickClaude(report, planTier)],
    [chips.codex, pickCodex(report)],
    [chips.cursor, pickCursor(report)],
    [chips.gemini, pickGemini(report)],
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

function pickGemini(report: UsageReport): Pick {
  const summary = report.geminiSummary;
  // Models are sorted most used first, so the first one is the limit that bites.
  const top = summary?.available ? summary.models[0] : undefined;
  if (!top) {
    return {
      state: { session: null, weekly: null, layout: "weekly-only", weeklyUnit: "day" },
      tooltip: `Gemini — ${summary?.message ?? "no plan data yet"}`,
    };
  }
  const suffix = top.resetsAt ? resetSuffix(top.resetsAt, report.nowSeconds) : null;
  return {
    state: { session: null, weekly: top.usedPercent, layout: "weekly-only", weeklyUnit: "day" },
    tooltip: `Gemini · ${top.modelId} ${fmt(top.usedPercent)}` + (suffix ? ` · ${suffix}` : ""),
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

// Anthropic Claude burst: 8-pointed asterisk with concave sides, in the
// brand orange. Approximation — recognizable at 14px without licensed art.
function claudeGlyphSvg(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute(
    "d",
    "M12 1 L13.2 8.4 L18.4 3.2 L15.6 9.8 L22.8 9 L16 12 L22.8 15 L15.6 14.2 L18.4 20.8 L13.2 15.6 L12 23 L10.8 15.6 L5.6 20.8 L8.4 14.2 L1.2 15 L8 12 L1.2 9 L8.4 9.8 L5.6 3.2 L10.8 8.4 Z",
  );
  path.setAttribute("fill", "#d97706");
  svg.append(path);
  return svg;
}

// Cursor mark: dark rounded square with a simplified isometric-cube glyph.
// Approximation — reads as the Cursor logo at 14px without licensed art.
function cursorGlyphSvg(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  rect.setAttribute("x", "1");
  rect.setAttribute("y", "1");
  rect.setAttribute("width", "22");
  rect.setAttribute("height", "22");
  rect.setAttribute("rx", "5");
  rect.setAttribute("fill", "#111111");
  const cube = document.createElementNS("http://www.w3.org/2000/svg", "path");
  cube.setAttribute(
    "d",
    "M12 4.5 L18.5 8.25 L18.5 15.75 L12 19.5 L5.5 15.75 L5.5 8.25 Z M5.5 8.25 L12 12 L18.5 8.25 M12 12 L12 19.5",
  );
  cube.setAttribute("stroke", "#f3f3f3");
  cube.setAttribute("stroke-width", "1.2");
  cube.setAttribute("fill", "none");
  cube.setAttribute("stroke-linejoin", "round");
  svg.append(rect, cube);
  return svg;
}

// Gemini mark: four-pointed sparkle in a blue-to-cyan gradient.
// Approximation — reads as the Gemini logo at 14px without licensed art.
function geminiGlyphSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  const gradient = document.createElementNS(ns, "linearGradient");
  const id = `gemini-glyph-${++geminiGlyphCounter}`;
  gradient.id = id;
  gradient.setAttribute("x1", "0");
  gradient.setAttribute("y1", "1");
  gradient.setAttribute("x2", "1");
  gradient.setAttribute("y2", "0");
  for (const [offset, color] of [
    ["0", "#4f7df5"],
    ["1", "#0ea5e9"],
  ]) {
    const stop = document.createElementNS(ns, "stop");
    stop.setAttribute("offset", offset);
    stop.setAttribute("stop-color", color);
    gradient.append(stop);
  }
  const defs = document.createElementNS(ns, "defs");
  defs.append(gradient);
  const path = document.createElementNS(ns, "path");
  path.setAttribute(
    "d",
    "M12 1 C12.9 7.2 16.8 11.1 23 12 C16.8 12.9 12.9 16.8 12 23 C11.1 16.8 7.2 12.9 1 12 C7.2 11.1 11.1 7.2 12 1 Z",
  );
  path.setAttribute("fill", `url(#${id})`);
  svg.append(defs, path);
  return svg;
}

let geminiGlyphCounter = 0;

// OpenAI/Codex mark: dark rounded square with a simplified stylized swirl.
// Approximation — kept as a dark chip that reads as "the other one" next
// to the orange Claude mark.
function codexGlyphSvg(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  rect.setAttribute("x", "1");
  rect.setAttribute("y", "1");
  rect.setAttribute("width", "22");
  rect.setAttribute("height", "22");
  rect.setAttribute("rx", "11");
  rect.setAttribute("fill", "#111111");
  const inner = document.createElementNS("http://www.w3.org/2000/svg", "path");
  // Simplified OpenAI-style knot: three curves inside a circle.
  inner.setAttribute(
    "d",
    "M12 5.5 A 6.5 6.5 0 0 1 18.5 12 A 6.5 6.5 0 0 1 12 18.5 A 6.5 6.5 0 0 1 5.5 12 A 6.5 6.5 0 0 1 12 5.5 M12 8.2 A 3.8 3.8 0 0 0 8.2 12 M15.8 12 A 3.8 3.8 0 0 0 12 8.2 M12 15.8 A 3.8 3.8 0 0 0 15.8 12 M8.2 12 A 3.8 3.8 0 0 0 12 15.8",
  );
  inner.setAttribute("stroke", "#f3f3f3");
  inner.setAttribute("stroke-width", "1.1");
  inner.setAttribute("fill", "none");
  inner.setAttribute("stroke-linecap", "round");
  svg.append(rect, inner);
  return svg;
}
