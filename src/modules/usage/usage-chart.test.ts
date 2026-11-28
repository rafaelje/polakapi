import { describe, expect, it } from "vitest";
import {
  buildChartDays,
  mountUsageChart,
  monotonePath,
  niceTicks,
  spreadLabels,
  xTickIndexes,
} from "./usage-chart";
import type { DailyBucket, TokenTotals } from "./types";

const tokens = (total: number): TokenTotals => ({
  input: total,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  total,
});

const bucket = (date: string, claude: number, codex = 0, cursor = 0, gemini = 0): DailyBucket => ({
  date,
  claude: tokens(claude),
  codex: tokens(codex),
  cursor: tokens(cursor),
  gemini: tokens(gemini),
});

const NOW = Date.parse("2026-11-27T15:00:00Z");

describe("buildChartDays", () => {
  it("fills every UTC day in the range and zeroes days without activity", () => {
    const days = buildChartDays([bucket("2026-11-25", 100), bucket("2026-11-27", 50, 5)], 4, NOW);
    expect(days.map((d) => d.date)).toEqual([
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
    ]);
    expect(days.map((d) => d.values.claude.total)).toEqual([0, 100, 0, 50]);
    expect(days[3].values.codex.total).toBe(5);
    expect(days[3].values.gemini.total).toBe(0);
  });

  it("starts at the oldest dated bucket for the all-time range and skips unknown dates", () => {
    const days = buildChartDays(
      [bucket("unknown", 999), bucket("2026-11-25", 1)],
      Number.POSITIVE_INFINITY,
      NOW,
    );
    expect(days.map((d) => d.date)).toEqual(["2026-11-25", "2026-11-26", "2026-11-27"]);
  });
});

describe("chart geometry helpers", () => {
  it("picks round ticks that cover the maximum", () => {
    expect(niceTicks(0)).toEqual([0]);
    expect(niceTicks(3_400_000)).toEqual([0, 1_000_000, 2_000_000, 3_000_000, 4_000_000]);
    const ticks = niceTicks(87);
    expect(ticks[0]).toBe(0);
    expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(87);
  });

  it("never overshoots below the baseline between a peak and zero days", () => {
    const path = monotonePath([
      [0, 100],
      [10, 0],
      [20, 100],
      [30, 100],
    ]);
    const ys = [...path.matchAll(/-?\d+(?:\.\d+)?/g)]
      .map((m) => Number(m[0]))
      .filter((_, i) => i % 2 === 1);
    expect(Math.max(...ys)).toBeLessThanOrEqual(100);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
  });

  it("spreads colliding end labels apart while keeping them inside the plot", () => {
    const placed = spreadLabels([200, 200, 200], 13, 10, 200);
    const sorted = [...placed].sort((a, b) => a - b);
    expect(sorted[1] - sorted[0]).toBeGreaterThanOrEqual(13);
    expect(sorted[2] - sorted[1]).toBeGreaterThanOrEqual(13);
    expect(sorted[2]).toBeLessThanOrEqual(200);
  });

  it("labels today and spaces day labels evenly", () => {
    const ticks = xTickIndexes(30, 700);
    expect(ticks[ticks.length - 1]).toBe(29);
    const gaps = new Set(ticks.slice(1).map((t, i) => t - ticks[i]));
    expect(gaps.size).toBe(1);
    expect(xTickIndexes(1, 700)).toEqual([0]);
  });
});

describe("mountUsageChart", () => {
  it("draws one line per CLI with usage and shows every CLI in the tooltip", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const chart = mountUsageChart(host);
    chart.update(
      buildChartDays([bucket("2026-11-26", 1_200_000, 300_000, 0, 80_000)], 3, NOW),
      false,
    );

    expect(host.querySelectorAll(".usage-chart-line")).toHaveLength(3);
    expect(host.querySelector(".usage-chart-gemini.usage-chart-line")).not.toBeNull();
    expect(host.querySelector(".usage-chart-legend")?.textContent).toContain("Claude1.20M");

    host.focus();
    host.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    const tooltip = host.querySelector<HTMLElement>(".usage-chart-tooltip")!;
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("1.20M");
    expect(tooltip.textContent).toContain("Cursor");
    expect(tooltip.textContent).toContain("80kGemini");
    chart.dispose();
  });
});
