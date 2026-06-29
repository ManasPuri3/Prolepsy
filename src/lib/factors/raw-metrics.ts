/**
 * Raw metric computation — one value per MetricKey per company.
 *
 * All functions are pure; no DB access. The caller (compute-scores.ts or a
 * test script) is responsible for fetching TtmMetrics and price history and
 * passing them in.
 *
 * return_12_1_vs_sector is NOT computed here — it requires the sector median
 * of return_12_1 across the peer pool, which is computed in compute-scores.ts
 * after all tickers have their individual metrics. Set it to null here.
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

  // --- Momentum metrics (require price history) ---

  const priceNow  = priceAtOffset(prices, 0);    // T
  const price1m   = priceAtOffset(prices, 21);   // T - 21 trading days (~1 month)
  const price12m  = priceAtOffset(prices, 252);  // T - 252 trading days (~12 months)

  // 12-1 month momentum: T-21 vs T-252 (skips the last month of reversal noise)
  const return_12_1: number | null =
    price1m != null && price12m != null && price12m !== 0
      ? price1m / price12m - 1
      : null;

  const return_1m: number | null =
    priceNow != null && price1m != null && price1m !== 0
      ? priceNow / price1m - 1
      : null;

  // Sector-relative momentum is computed after all peers are collected (compute-scores.ts).
  const return_12_1_vs_sector: number | null = null;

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
    return_1m,
    return_12_1_vs_sector,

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
