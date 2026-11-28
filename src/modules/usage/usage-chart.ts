import { formatTokens } from "./aggregate";
import type { DailyBucket, TokenTotals } from "./types";

// Daily token usage per CLI as a line chart: continuous UTC days (gaps are
// zero), one 2px monotone line per CLI with a soft area wash, direct labels at
// the line ends, and a crosshair + tooltip that snaps to the nearest day.

export type ChartProvider = "claude" | "codex" | "cursor" | "gemini";

export const CHART_SERIES: ReadonlyArray<{ id: ChartProvider; label: string }> = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "cursor", label: "Cursor" },
  { id: "gemini", label: "Gemini" },
];

export interface ChartDay {
  date: string;
  values: Record<ChartProvider, TokenTotals>;
}

const ZERO: TokenTotals = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  total: 0,
};
const DAY_MS = 86_400_000;
const SVG_NS = "http://www.w3.org/2000/svg";
const HEIGHT = 220;
const MARGIN = { top: 14, right: 72, bottom: 26, left: 46 };
const LABEL_GAP = 13;

/**
 * Builds one entry per UTC day from `days - 1` days before `nowMs` through
 * that day, filling days without activity with zeros. `days` of Infinity
 * starts at the oldest dated bucket.
 */
export function buildChartDays(
  daily: readonly DailyBucket[],
  days: number,
  nowMs: number,
): ChartDay[] {
  const byDate = new Map<string, DailyBucket>();
  for (const bucket of daily) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(bucket.date)) byDate.set(bucket.date, bucket);
  }
  const end = startOfUtcDay(nowMs);
  let start = end - (days - 1) * DAY_MS;
  if (!Number.isFinite(days)) {
    const oldest = [...byDate.keys()].sort()[0];
    start = oldest ? Date.parse(`${oldest}T00:00:00Z`) : end;
  }
  const out: ChartDay[] = [];
  for (let t = Math.min(start, end); t <= end; t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    const bucket = byDate.get(date);
    out.push({
      date,
      values: {
        claude: bucket?.claude ?? ZERO,
        codex: bucket?.codex ?? ZERO,
        cursor: bucket?.cursor ?? ZERO,
        gemini: bucket?.gemini ?? ZERO,
      },
    });
  }
  return out;
}

/** Round axis ticks (1/2/5 × 10^n) covering 0..max with about `count` steps. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0];
  const raw = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * magnitude >= raw) ?? 10) * magnitude;
  const ticks: number[] = [];
  for (let v = 0; v < max + step; v += step) ticks.push(v);
  return ticks;
}

/**
 * Monotone cubic (Fritsch–Carlson) path: smooth like a spline but never
 * overshoots, so a zero day never dips below the baseline.
 */
export function monotonePath(points: ReadonlyArray<readonly [number, number]>): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M${points[0][0]},${points[0][1]}`;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(points[i + 1][0] - points[i][0]);
    slope.push((points[i + 1][1] - points[i][1]) / dx[i]);
  }
  const tangent: number[] = [slope[0]];
  for (let i = 1; i < n - 1; i++) {
    tangent.push(slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2);
  }
  tangent.push(slope[n - 2]);
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      tangent[i] = 0;
      tangent[i + 1] = 0;
      continue;
    }
    const a = tangent[i] / slope[i];
    const b = tangent[i + 1] / slope[i];
    const h = a * a + b * b;
    if (h > 9) {
      const s = 3 / Math.sqrt(h);
      tangent[i] = s * a * slope[i];
      tangent[i + 1] = s * b * slope[i];
    }
  }
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    const h = dx[i] / 3;
    d += `C${x0 + h},${y0 + tangent[i] * h},${x1 - h},${y1 - tangent[i + 1] * h},${x1},${y1}`;
  }
  return d;
}

/** Spreads label centers so neighbours sit at least `gap` apart, keeping order. */
export function spreadLabels(
  ys: readonly number[],
  gap: number,
  min: number,
  max: number,
): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const placed = order.map((o) => o.y);
  for (let k = 1; k < placed.length; k++) {
    placed[k] = Math.max(placed[k], placed[k - 1] + gap);
  }
  const overflow = placed.length ? placed[placed.length - 1] - max : 0;
  if (overflow > 0) for (let k = 0; k < placed.length; k++) placed[k] -= overflow;
  for (let k = placed.length - 2; k >= 0; k--) {
    placed[k] = Math.min(placed[k], placed[k + 1] - gap);
  }
  const first = placed.length ? min - placed[0] : 0;
  if (first > 0) for (let k = 0; k < placed.length; k++) placed[k] += first;
  const out: number[] = new Array<number>(ys.length);
  order.forEach((o, k) => (out[o.i] = placed[k]));
  return out;
}

export interface UsageChartHandle {
  update(days: readonly ChartDay[], animate: boolean): void;
  dispose(): void;
}

let chartCounter = 0;

export function mountUsageChart(host: HTMLElement): UsageChartHandle {
  const uid = `usage-chart-${++chartCounter}`;
  host.classList.add("usage-chart");
  host.tabIndex = 0;
  host.setAttribute("role", "img");

  const legend = document.createElement("div");
  legend.className = "usage-chart-legend";
  const frame = document.createElement("div");
  frame.className = "usage-chart-frame";
  const tooltip = document.createElement("div");
  tooltip.className = "usage-chart-tooltip";
  tooltip.hidden = true;
  frame.append(tooltip);
  host.replaceChildren(legend, frame);

  let data: readonly ChartDay[] = [];
  let hover: number | null = null;
  let geometry: Geometry | null = null;
  let lastWidth = 0;

  const render = (animate: boolean): void => {
    const width = Math.max(260, Math.floor(frame.clientWidth || host.clientWidth || 640));
    lastWidth = width;
    frame.querySelector("svg")?.remove();
    renderLegend(legend, data);
    if (data.length === 0) return;
    geometry = layout(data, width);
    const svg = drawChart(uid, data, geometry, animate);
    frame.prepend(svg);
    host.setAttribute("aria-label", describe(data));
    paintHover();
  };

  const paintHover = (): void => {
    const svg = frame.querySelector("svg");
    if (!svg || !geometry) return;
    svg.querySelector(".usage-chart-hover")?.remove();
    if (hover === null || hover >= data.length) {
      tooltip.hidden = true;
      return;
    }
    svg.append(drawHover(data, geometry, hover));
    renderTooltip(tooltip, data[hover], geometry, hover);
  };

  const indexAt = (clientX: number): number | null => {
    if (!geometry) return null;
    const rect = frame.getBoundingClientRect();
    const x = clientX - rect.left;
    const i = Math.round((x - geometry.left) / geometry.step);
    return Math.min(data.length - 1, Math.max(0, i));
  };

  const onMove = (event: PointerEvent): void => {
    const i = indexAt(event.clientX);
    if (i === hover) return;
    hover = i;
    paintHover();
  };
  const onLeave = (): void => {
    if (document.activeElement === host) return;
    hover = null;
    paintHover();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (data.length === 0) return;
    const current = hover ?? data.length - 1;
    if (event.key === "ArrowLeft") hover = Math.max(0, current - 1);
    else if (event.key === "ArrowRight") hover = Math.min(data.length - 1, current + 1);
    else if (event.key === "Home") hover = 0;
    else if (event.key === "End") hover = data.length - 1;
    else if (event.key === "Escape") hover = null;
    else return;
    event.preventDefault();
    paintHover();
  };
  const onFocus = (): void => {
    if (hover === null && data.length) {
      hover = data.length - 1;
      paintHover();
    }
  };
  const onBlur = (): void => {
    hover = null;
    paintHover();
  };

  frame.addEventListener("pointermove", onMove);
  frame.addEventListener("pointerleave", onLeave);
  host.addEventListener("keydown", onKey);
  host.addEventListener("focus", onFocus);
  host.addEventListener("blur", onBlur);

  const observer =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          const width = Math.floor(frame.clientWidth);
          if (width > 0 && width !== lastWidth && data.length) render(false);
        });
  observer?.observe(frame);

  return {
    update(days, animate) {
      data = days;
      if (hover !== null && hover >= data.length) hover = null;
      render(animate);
    },
    dispose() {
      observer?.disconnect();
      frame.removeEventListener("pointermove", onMove);
      frame.removeEventListener("pointerleave", onLeave);
      host.removeEventListener("keydown", onKey);
      host.removeEventListener("focus", onFocus);
      host.removeEventListener("blur", onBlur);
      host.replaceChildren();
    },
  };
}

interface Geometry {
  width: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  step: number;
  yMax: number;
  ticks: number[];
  x(i: number): number;
  y(v: number): number;
}

function layout(data: readonly ChartDay[], width: number): Geometry {
  const max = Math.max(0, ...data.flatMap((d) => CHART_SERIES.map((s) => d.values[s.id].total)));
  const ticks = niceTicks(max);
  const yMax = ticks[ticks.length - 1] || 1;
  const left = MARGIN.left;
  const right = width - MARGIN.right;
  const top = MARGIN.top;
  const bottom = HEIGHT - MARGIN.bottom;
  const step = data.length > 1 ? (right - left) / (data.length - 1) : 0;
  return {
    width,
    left,
    right,
    top,
    bottom,
    step,
    yMax,
    ticks,
    x: (i) => (data.length > 1 ? left + i * step : (left + right) / 2),
    y: (v) => bottom - (v / yMax) * (bottom - top),
  };
}

function activeSeries(data: readonly ChartDay[]): typeof CHART_SERIES {
  return CHART_SERIES.filter((s) => data.some((d) => d.values[s.id].total > 0));
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

function drawChart(
  uid: string,
  data: readonly ChartDay[],
  g: Geometry,
  animate: boolean,
): SVGSVGElement {
  const svg = svgEl("svg", {
    width: g.width,
    height: HEIGHT,
    viewBox: `0 0 ${g.width} ${HEIGHT}`,
    "aria-hidden": "true",
  });
  svg.classList.toggle("usage-chart-animate", animate);

  const defs = svgEl("defs");
  for (const s of CHART_SERIES) {
    const gradient = svgEl("linearGradient", { id: `${uid}-${s.id}`, x1: 0, y1: 0, x2: 0, y2: 1 });
    gradient.append(
      svgEl("stop", {
        offset: "0%",
        class: `usage-chart-stop usage-chart-${s.id}`,
        "stop-opacity": 0.22,
      }),
      svgEl("stop", {
        offset: "100%",
        class: `usage-chart-stop usage-chart-${s.id}`,
        "stop-opacity": 0,
      }),
    );
    defs.append(gradient);
  }
  svg.append(defs);

  const grid = svgEl("g", { class: "usage-chart-grid" });
  for (const tick of g.ticks) {
    const y = g.y(tick);
    grid.append(
      svgEl("line", {
        x1: g.left,
        x2: g.right,
        y1: y,
        y2: y,
        class: tick === 0 ? "usage-chart-baseline" : "usage-chart-gridline",
      }),
    );
    const label = svgEl("text", { x: g.left - 8, y, class: "usage-chart-ytick" });
    label.textContent = formatTokens(tick).replace(/\.0+(?=[kMB]$)/, "");
    grid.append(label);
  }
  for (const i of xTickIndexes(data.length, g.right - g.left)) {
    const label = svgEl("text", {
      x: g.x(i),
      y: g.bottom + 17,
      class: "usage-chart-xtick",
      "text-anchor": i === 0 ? "start" : i === data.length - 1 ? "end" : "middle",
    });
    label.textContent = shortDate(data[i].date);
    grid.append(label);
  }
  svg.append(grid);

  const series = activeSeries(data);
  const plot = svgEl("g", { class: "usage-chart-plot" });
  for (const s of series) {
    const points = data.map((d, i) => [g.x(i), g.y(d.values[s.id].total)] as const);
    const line = monotonePath(points);
    if (data.length > 1) {
      const area = `${line}L${g.x(data.length - 1)},${g.bottom}L${g.x(0)},${g.bottom}Z`;
      plot.append(
        svgEl("path", { d: area, fill: `url(#${uid}-${s.id})`, class: "usage-chart-area" }),
      );
    }
    plot.append(
      svgEl("path", {
        d: line,
        class: `usage-chart-line usage-chart-${s.id}`,
        pathLength: 1,
      }),
    );
    if (data.length === 1) {
      plot.append(
        svgEl("circle", {
          cx: points[0][0],
          cy: points[0][1],
          r: 4,
          class: `usage-chart-dot usage-chart-${s.id}`,
        }),
      );
    }
  }
  svg.append(plot);

  const last = data.length - 1;
  const ends = series.map((s) => g.y(data[last].values[s.id].total));
  const placed = spreadLabels(ends, LABEL_GAP, g.top + 4, g.bottom);
  const labels = svgEl("g", { class: "usage-chart-end-labels" });
  series.forEach((s, k) => {
    const x = g.x(last) + 8;
    labels.append(
      svgEl("line", {
        x1: x,
        x2: x + 8,
        y1: placed[k],
        y2: placed[k],
        class: `usage-chart-key usage-chart-${s.id}`,
      }),
    );
    const text = svgEl("text", { x: x + 12, y: placed[k], class: "usage-chart-end-label" });
    text.textContent = s.label;
    labels.append(text);
  });
  svg.append(labels);
  return svg;
}

function drawHover(data: readonly ChartDay[], g: Geometry, index: number): SVGGElement {
  const group = svgEl("g", { class: "usage-chart-hover" });
  const x = g.x(index);
  group.append(
    svgEl("line", { x1: x, x2: x, y1: g.top, y2: g.bottom, class: "usage-chart-crosshair" }),
  );
  for (const s of activeSeries(data)) {
    group.append(
      svgEl("circle", {
        cx: x,
        cy: g.y(data[index].values[s.id].total),
        r: 4,
        class: `usage-chart-dot usage-chart-${s.id}`,
      }),
    );
  }
  return group;
}

function renderTooltip(tooltip: HTMLElement, day: ChartDay, g: Geometry, index: number): void {
  tooltip.replaceChildren();
  const heading = document.createElement("div");
  heading.className = "usage-chart-tooltip-date";
  heading.textContent = longDate(day.date);
  tooltip.append(heading);
  let total = 0;
  for (const s of CHART_SERIES) {
    const totals = day.values[s.id];
    total += totals.total;
    tooltip.append(tooltipRow(s.label, formatTokens(totals.total), s.id));
  }
  tooltip.append(tooltipRow("Total", formatTokens(total), null));
  tooltip.hidden = false;
  const x = g.x(index);
  const flip = x > g.width / 2;
  tooltip.style.left = flip ? "" : `${x + 12}px`;
  tooltip.style.right = flip ? `${g.width - x + 12}px` : "";
  tooltip.style.top = `${g.top}px`;
}

function tooltipRow(label: string, value: string, series: ChartProvider | null): HTMLElement {
  const row = document.createElement("div");
  row.className = series
    ? "usage-chart-tooltip-row"
    : "usage-chart-tooltip-row usage-chart-tooltip-total";
  const key = document.createElement("span");
  key.className = series
    ? `usage-chart-tooltip-key usage-chart-${series}`
    : "usage-chart-tooltip-key";
  const strong = document.createElement("strong");
  strong.textContent = value;
  const name = document.createElement("span");
  name.className = "usage-chart-tooltip-name";
  name.textContent = label;
  row.append(key, strong, name);
  return row;
}

function renderLegend(legend: HTMLElement, data: readonly ChartDay[]): void {
  legend.replaceChildren();
  for (const s of CHART_SERIES) {
    const total = data.reduce((acc, d) => acc + d.values[s.id].total, 0);
    const item = document.createElement("span");
    item.className = "usage-chart-legend-item";
    item.classList.toggle("usage-chart-legend-empty", total === 0);
    const key = document.createElement("span");
    key.className = `usage-chart-legend-key usage-chart-${s.id}`;
    const name = document.createElement("span");
    name.textContent = s.label;
    const value = document.createElement("strong");
    value.textContent = total === 0 ? "—" : formatTokens(total);
    item.append(key, name, value);
    legend.append(item);
  }
}

/** Indexes for x labels: first, last, and evenly spaced ones that fit. */
export function xTickIndexes(count: number, plotWidth: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const slots = Math.max(2, Math.min(count, Math.floor(plotWidth / 70) + 1));
  // An even day step anchored on today keeps the gaps between labels equal.
  const step = Math.max(1, Math.ceil((count - 1) / (slots - 1)));
  const out: number[] = [];
  for (let i = count - 1; i >= 0; i -= step) out.unshift(i);
  return out;
}

function describe(data: readonly ChartDay[]): string {
  const parts = CHART_SERIES.map((s) => {
    const total = data.reduce((acc, d) => acc + d.values[s.id].total, 0);
    return `${s.label} ${formatTokens(total)}`;
  });
  return `Daily tokens from ${longDate(data[0].date)} to ${longDate(data[data.length - 1].date)}: ${parts.join(", ")}. Use arrow keys to inspect each day.`;
}

function startOfUtcDay(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

const SHORT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const LONG = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function shortDate(iso: string): string {
  return SHORT.format(Date.parse(`${iso}T00:00:00Z`));
}

function longDate(iso: string): string {
  return LONG.format(Date.parse(`${iso}T00:00:00Z`));
}
