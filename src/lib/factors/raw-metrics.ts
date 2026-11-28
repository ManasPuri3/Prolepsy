/**
 * Raw metric computation — one value per MetricKey per company.
 *
 * All functions are pure; no DB access. The caller (compute-scores.ts or a
 * test script) is responsible for fetching TtmMetrics and price history and
 * passing them in.
 */

import type { TtmMetrics } from "./ttm";
import type { MetricKey } from "./definitions";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PricePoint = { date: string; close: number };

export type RawMetrics = Record<MetricKey, number | null> & {
  // Derived intermediates — not MetricKeys but needed downstream
  enterpriseValue:  number | null;
  investedCapital:  number | null;
  tangibleEquity:   number | null;
  netDebt:          number | null;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeDivide(
  numerator: number | null,
  denominator: number | null,
  opts?: { requirePositive?: boolean },
): number | null {
  if (numerator == null || denominator == null) return null;
  if (denominator === 0) return null;
  if (opts?.requirePositive && denominator <= 0) return null;
  return numerator / denominator;
}

/**
 * Coefficient of variation of an array of numbers.
 * Returns null when the array has fewer than 2 elements or mean is zero.
 */
function coefficientOfVariation(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean === 0) return null;
  const variance =
    values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / Math.abs(mean);
}

/** Population standard deviation. Returns null for an empty array. */
function populationStdev(values: number[]): number | null {
  if (values.length === 0) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Revenue stability: 1 - cv(quarterly YoY revenue growth rates).
 *
 * quarterlyRevenue is the last 8 quarters DESC (index 0 = most recent).
 * YoY growth for quarter i: (rev[i] / rev[i+4]) - 1
 * We compute up to 4 YoY rates and require at least 2 valid ones.
 * Clamped to [0, 1] — extremely volatile companies should not go negative.
 */
function computeRevenueStability(
  quarterlyRevenue: (number | null)[],
): number | null {
  if (quarterlyRevenue.length < 8) return null;
  const rates: number[] = [];
  for (let i = 0; i < 4; i++) {
    const current = quarterlyRevenue[i];
    const prior   = quarterlyRevenue[i + 4];
    if (current == null || prior == null || prior === 0) continue;
    rates.push(current / prior - 1);
  }
  if (rates.length < 2) return null;
  const cv = coefficientOfVariation(rates);
  if (cv == null) return null;
  return Math.max(0, Math.min(1, 1 - cv));
}

/**
 * Daily returns smaller than this in magnitude count as flat (neither up nor down).
 * Yahoo's adjusted closes are float32-precision (~6e-8 relative per step) and the rounding
 * differs between requests, so a zero total-return day — an unchanged close, or an ex-dividend
 * day whose price drop equals the dividend (GNTX 2026-01-07) — can come out as ±1–3 float32
 * steps (~1.8e-7) and flip between "up" and "not up" from one run to the next. The smallest real
 * move in the universe (one cent on NVR at ~$8,100) is ~1.2e-6, comfortably above this.
 */
export const FLAT_RETURN_EPS = 5e-7;

/**
 * The batch's reference trading session: the most common latest-price date across tickers
 * (ties → the later date). A ticker whose newest valid close is older than this has a stale
 * tail (e.g. Yahoo returning null closes for recent sessions) and must not have momentum
 * computed as of that older date — see momentumPriceSeries().
 */
export function referenceSessionDate(latestDates: Iterable<string>): string | null {
  const counts = new Map<string, number>();
  for (const d of latestDates) counts.set(d, (counts.get(d) ?? 0) + 1);
  let best: string | null = null, bestN = 0;
  for (const [d, n] of counts) if (n > bestN || (n === bestN && best != null && d > best)) { best = d; bestN = n; }
  return best;
}

/** Price series for momentum: the series itself when current, else [] (momentum → null). */
export function momentumPriceSeries(prices: PricePoint[], referenceDate: string | null): PricePoint[] {
  if (referenceDate == null || prices.length === 0) return prices;
  return prices[0].date >= referenceDate ? prices : [];
}

/**
 * Price at approximately N trading days ago.
 * prices must be sorted DESC by date (index 0 = most recent).
 * Returns null when the array is shorter than n+1 elements.
 */
function priceAtOffset(prices: PricePoint[], n: number): number | null {
  return prices.length > n ? (prices[n]?.close ?? null) : null;
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

export function computeRawMetrics(
  ttm: TtmMetrics,
  prices: PricePoint[], // sorted DESC by date; length ≥ 253 for full momentum
): RawMetrics {
  const c  = ttm.current;
  const py = ttm.priorYear;
  const ty = ttm.threeYearAgo;

  // --- Derived balance sheet intermediates ---

  const cash  = ttm.cashAndEquivalents;
  const debt  = ttm.totalDebt;
  const mc    = ttm.marketCap;
  const equity = ttm.totalEquity;

  const netDebt =
    debt != null && cash != null ? debt - cash : null;

  const enterpriseValue =
    mc != null && debt != null && cash != null ? mc + debt - cash : null;

  const investedCapital =
    equity != null && debt != null && cash != null
      ? equity + debt - cash
      : null;

  // Tangible equity = equity - goodwill & intangibles.
  // NOTE: ttm.tangibleBookValue is populated from EDGAR concept "TangibleAssets" which
  // is a TOTAL ASSET concept (assets - intangibles), not an equity concept. Using it
  // directly here would produce wildly wrong P/TBV and ROTE values. Always derive from
  // equity side: equity - goodwillAndIntangibles.
  const tangibleEquity: number | null =
    equity != null && ttm.goodwillAndIntangibles != null
      ? equity - ttm.goodwillAndIntangibles
      : null;

  // --- Value metrics ---

  const pe_ttm   = safeDivide(mc, c.netIncome, { requirePositive: true });
  const ev_ebitda = safeDivide(enterpriseValue, c.ebitda, { requirePositive: true });
  const p_fcf    = safeDivide(mc, c.freeCashFlow, { requirePositive: true });
  const p_b      = safeDivide(mc, equity);
  // p_tbv: require positive tangible book — negative TBV is meaningless for ratio
  const p_tbv    = safeDivide(mc, tangibleEquity, { requirePositive: true });

  // --- Quality metrics ---

  const roic = safeDivide(c.netIncome, investedCapital, { requirePositive: true });

  const gross_margin    = safeDivide(c.grossProfit, c.revenue);
  const operating_margin = safeDivide(c.operatingIncome, c.revenue);
  const net_profit_margin = safeDivide(c.netIncome, c.revenue);

  const revenue_stability = computeRevenueStability(ttm.quarterlyRevenue);

  const roe  = safeDivide(c.netIncome, equity, { requirePositive: true });
  const rote = safeDivide(c.netIncome, tangibleEquity, { requirePositive: true });

  // --- Growth metrics ---

  const revenue_growth_yoy: number | null =
    c.revenue != null && py?.revenue != null && py.revenue !== 0
      ? c.revenue / py.revenue - 1
      : null;

  const eps_growth_yoy: number | null =
    c.epsDiluted != null && py?.epsDiluted != null && py.epsDiluted !== 0
      ? c.epsDiluted / py.epsDiluted - 1
      : null;

  const fcf_growth_yoy: number | null =
    c.freeCashFlow != null &&
    py?.freeCashFlow != null &&
    py.freeCashFlow !== 0
      ? c.freeCashFlow / py.freeCashFlow - 1
      : null;

  // 3-year CAGR: requires threeYearAgo window (12+ quarters).
  // (currentRevenue / threeYearAgoRevenue)^(1/3) - 1
  const revenue_cagr_3yr: number | null =
    c.revenue != null && ty?.revenue != null && ty.revenue > 0
      ? (c.revenue / ty.revenue) ** (1 / 3) - 1
      : null;

  // --- Momentum metrics (4-signal model; require 253+ daily price points) ---
  //
  // All four signals are all-or-nothing: a ticker either has a full trailing
  // 252-trading-day window or every momentum metric is null. No partial windows —
  // see definitions.ts for the rationale (matches the spec's "do not fabricate values").

  const MOMENTUM_LOOKBACK_DAYS = 252;
  const hasFullMomentumWindow = prices.length >= MOMENTUM_LOOKBACK_DAYS + 1;

  let return_12_1: number | null = null;
  let return_3_1: number | null = null;
  let momentum_risk_adjusted: number | null = null;
  let trend_consistency: number | null = null;

  if (hasFullMomentumWindow) {
    const price1m  = priceAtOffset(prices, 21);   // T - 21 trading days (~1 month)
    const price3m  = priceAtOffset(prices, 63);   // T - 63 trading days (~3 months)
    const price12m = priceAtOffset(prices, 252);  // T - 252 trading days (~12 months)

    // Signal 1 (weight 0.40): 12-1 month return — skips the last month of reversal noise
    return_12_1 =
      price1m != null && price12m != null && price12m !== 0
        ? price1m / price12m - 1
        : null;

    // Signal 2 (weight 0.20): 3-1 month return
    return_3_1 =
      price1m != null && price3m != null && price3m !== 0
        ? price1m / price3m - 1
        : null;

    // Daily returns over the trailing 252 trading days, used by signals 3 and 4
    const dailyReturns: number[] = [];
    for (let i = 0; i < MOMENTUM_LOOKBACK_DAYS; i++) {
      const pToday = prices[i]?.close;
      const pPrev  = prices[i + 1]?.close;
      if (pToday != null && pPrev != null && pPrev !== 0) {
        dailyReturns.push(pToday / pPrev - 1);
      }
    }

    // Signal 3 (weight 0.20): risk-adjusted momentum — 12-1 return ÷ stdev of daily returns
    const stdev = populationStdev(dailyReturns);
    momentum_risk_adjusted =
      return_12_1 != null && stdev != null && stdev !== 0 ? return_12_1 / stdev : null;

    // Signal 4 (weight 0.20): trend consistency — fraction of positive daily returns.
    // Rewards companies whose gains came smoothly rather than via a few volatile spikes.
    trend_consistency =
      dailyReturns.length > 0
        ? dailyReturns.filter((r) => r > FLAT_RETURN_EPS).length / dailyReturns.length
        : null;
  }

  // --- Financial health metrics ---

  const net_debt_ebitda = safeDivide(netDebt, c.ebitda, { requirePositive: true });

  // Interest coverage: operating income / interest expense.
  // Require positive interest expense — companies with no interest expense
  // get null rather than Infinity.
  const interest_coverage = safeDivide(
    c.operatingIncome,
    c.interestExpense,
    { requirePositive: true },
  );

  const current_ratio = safeDivide(
    ttm.currentAssets,
    ttm.currentLiabilities,
    { requirePositive: true },
  );

  return {
    // Value
    pe_ttm,
    ev_ebitda,
    p_fcf,
    p_b,
    p_tbv,

    // Quality
    roic,
    gross_margin,
    operating_margin,
    revenue_stability,
    roe,
    rote,
    net_profit_margin,

    // Growth
    revenue_growth_yoy,
    eps_growth_yoy,
    fcf_growth_yoy,
    revenue_cagr_3yr,

    // Momentum
    return_12_1,
    return_3_1,
    momentum_risk_adjusted,
    trend_consistency,

    // Financial health
    net_debt_ebitda,
    interest_coverage,
    current_ratio,

    // Derived intermediates
    enterpriseValue,
    investedCapital,
    tangibleEquity,
    netDebt,
  };
}
