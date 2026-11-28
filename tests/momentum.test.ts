import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeRawMetrics,
  momentumPriceSeries,
  referenceSessionDate,
  FLAT_RETURN_EPS,
  type PricePoint,
} from "@/lib/factors/raw-metrics";
import type { TtmMetrics, TtmWindow } from "@/lib/factors/ttm";

// Momentum only reads the price series; every fundamental input is null.
const emptyWindow: TtmWindow = {
  revenue: null, costOfRevenue: null, grossProfit: null, operatingIncome: null, ebitda: null,
  interestExpense: null, netIncome: null, epsDiluted: null, operatingCashFlow: null,
  capitalExpenditures: null, freeCashFlow: null, dividendsPaid: null,
};
const ttm: TtmMetrics = {
  ticker: "TEST", quartersAvailable: 4, completeness: 1, current: emptyWindow,
  priorYear: null, threeYearAgo: null, totalAssets: null, currentAssets: null,
  cashAndEquivalents: null, totalLiabilities: null, currentLiabilities: null, totalDebt: null,
  longTermDebt: null, totalEquity: null, tangibleBookValue: null, goodwillAndIntangibles: null,
  quarterlyRevenue: [], latestPrice: null, sharesOutstanding: null, marketCap: null,
};

/** DESC series (index 0 = most recent), one point per (synthetic) trading day. */
function series(closes: number[]): PricePoint[] {
  const t0 = Date.UTC(2026, 10, 27);
  return closes.map((close, i) => ({ date: new Date(t0 - i * 86_400_000).toISOString().slice(0, 10), close }));
}

test("12-1 and 3-1 returns use the T-21, T-63 and T-252 trading-day offsets", () => {
  const closes = Array.from({ length: 300 }, (_, i) => 100 + i); // index i → price 100+i
  const m = computeRawMetrics(ttm, series(closes));
  assert.equal(m.return_12_1, 121 / 352 - 1); // skips the most recent 21 trading days
  assert.equal(m.return_3_1, 121 / 163 - 1);
});

test("momentum is all-or-nothing below 253 price points", () => {
  const m = computeRawMetrics(ttm, series(Array.from({ length: 252 }, (_, i) => 100 + i)));
  for (const k of ["return_12_1", "return_3_1", "momentum_risk_adjusted", "trend_consistency"] as const) {
    assert.equal(m[k], null, k);
  }
});

test("trend consistency ignores float-noise returns on flat days", () => {
  // Unchanged closes carrying ±5e-9 relative noise (well under FLAT_RETURN_EPS)
  const noisy = Array.from({ length: 300 }, (_, i) => 100 * (1 + (i % 2 ? 5e-9 : -5e-9)));
  assert.equal(computeRawMetrics(ttm, series(noisy)).trend_consistency, 0);
});

test("trend consistency ignores float32 rounding on an ex-dividend zero-return day", () => {
  // GNTX 2026-01-07: price drop equal to the dividend, adjusted closes one float32 step apart
  const flat = Array.from({ length: 300 }, () => 23.968019485473633);
  flat[0] = 23.9680233001709;
  const r = flat[0] / flat[1] - 1;
  assert.ok(r > 0 && r < FLAT_RETURN_EPS, `noise return ${r} should sit under the threshold`);
  assert.equal(computeRawMetrics(ttm, series(flat)).trend_consistency, 0);
});

test("a one-cent daily rise on the highest-priced stock still counts as an up day", () => {
  const rising = Array.from({ length: 300 }, (_, i) => 8100 - i * 0.01); // DESC → +1¢/day
  assert.equal(computeRawMetrics(ttm, series(rising)).trend_consistency, 1);
});

test("reference session is the most common latest date (ties → later date)", () => {
  assert.equal(referenceSessionDate(["2026-11-27", "2026-11-27", "2026-11-19"]), "2026-11-27");
  assert.equal(referenceSessionDate(["2026-11-26", "2026-11-27"]), "2026-11-27");
  assert.equal(referenceSessionDate([]), null);
});

test("a stale price tail yields null momentum instead of stats as of an older date", () => {
  const stale = series(Array.from({ length: 300 }, (_, i) => 100 + i)).map((p) => ({
    ...p, date: new Date(Date.parse(p.date) - 8 * 86_400_000).toISOString().slice(0, 10),
  })); // newest valid close 8 days before the batch's reference session
  assert.equal(momentumPriceSeries(stale, "2026-11-27").length, 0);
  assert.equal(computeRawMetrics(ttm, momentumPriceSeries(stale, "2026-11-27")).return_12_1, null);
  const current = series(Array.from({ length: 300 }, (_, i) => 100 + i));
  assert.equal(momentumPriceSeries(current, "2026-11-27"), current);
});
