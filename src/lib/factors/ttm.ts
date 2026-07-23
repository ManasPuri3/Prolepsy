/**
 * TTM (trailing twelve months) aggregation.
 *
 * Edge-case policy — fewer than 4 quarterly rows:
 *   Flow items (revenue, earnings, OCF, etc.) are NULL when quartersAvailable < 4.
 *   Partial sums are not used. A 3-quarter sum is not comparable to a 4-quarter
 *   sum in cross-sectional percentile ranking and would silently bias every metric
 *   that uses an absolute flow value (P/E, EV/EBITDA, ROIC, margins).
 *
 *   Ratio metrics (e.g. gross margin = grossProfit / revenue) would tolerate
 *   partial windows because the same periods appear in both numerator and denominator,
 *   but the TTM layer does not know which downstream metrics are ratios. Producing
 *   null consistently lets the raw-metrics layer propagate nulls correctly, and the
 *   factor completeness score surfaces the missing data to the UI.
 *
 *   Stock items (balance sheet snapshots) require only 1 row — null if absent.
 *
 * Three windows:
 *   current      Q1–Q4   most recent 4 quarters
 *   priorYear    Q5–Q8   prior-year TTM — for YoY growth metrics
 *   threeYearAgo Q9–Q12  3-year-ago TTM — for revenue_cagr_3yr
 *
 * completeness: min(quartersAvailable, 4) / 4
 *   Carried on TtmMetrics for downstream visibility; does NOT replace the
 *   factor-level completeness (available sub-metrics / defined sub-metrics).
 */

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  securities,
  prices,
  incomeStatements,
  balanceSheets,
  cashFlows,
} from "@/lib/db/schema";

// ---------------------------------------------------------------------------
// Row types inferred from schema
// ---------------------------------------------------------------------------

type IncomeRow   = typeof incomeStatements.$inferSelect;
type BalanceRow  = typeof balanceSheets.$inferSelect;
type CashFlowRow = typeof cashFlows.$inferSelect;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Flow and stock items for a single 4-quarter TTM window. */
export type TtmWindow = {
  // Income statement — flow items (null when window has < 4 quarters or metric absent)
  revenue:         number | null;
  costOfRevenue:   number | null;
  grossProfit:     number | null;
  operatingIncome: number | null;
  ebitda:          number | null;
  interestExpense: number | null;
  netIncome:       number | null;
  epsDiluted:      number | null;

  // Cash flow — flow items
  operatingCashFlow:   number | null;
  capitalExpenditures: number | null;
  freeCashFlow:        number | null;
  dividendsPaid:       number | null;
};

export type TtmMetrics = {
  ticker: string;

  /**
   * Number of quarterly income-statement rows available in the DB (up to 16).
   * Drives window availability: current needs ≥4, priorYear ≥8, threeYearAgo ≥12.
   */
  quartersAvailable: number;

  /**
   * Fraction of a full TTM window present for the current period.
   * min(quartersAvailable, 4) / 4  →  0 | 0.25 | 0.50 | 0.75 | 1.00
   * Flow items in `current` are non-null only when this equals 1.
   */
  completeness: number;

  /** Most recent 4 quarters. Flow items null when completeness < 1. */
  current: TtmWindow;

  /** Quarters 5–8. Null object when quartersAvailable < 8. */
  priorYear: TtmWindow | null;

  /** Quarters 9–12. Null object when quartersAvailable < 12. */
  threeYearAgo: TtmWindow | null;

  // Balance sheet — latest quarterly snapshot (point-in-time, never summed)
  totalAssets:            number | null;
  currentAssets:          number | null;
  cashAndEquivalents:     number | null;
  totalLiabilities:       number | null;
  currentLiabilities:     number | null;
  totalDebt:              number | null;
  longTermDebt:           number | null;
  totalEquity:            number | null;
  tangibleBookValue:      number | null;
  goodwillAndIntangibles: number | null;

  // Individual quarterly revenue values — last 8 quarters DESC.
  // Used by raw-metrics.ts for revenue_stability (cv of quarterly YoY growth rates).
  // null element means that quarter's revenue was unavailable in EDGAR.
  quarterlyRevenue: (number | null)[];

  // Market data (from latest price row + securities.sharesOutstanding)
  latestPrice:       number | null;
  sharesOutstanding: number | null;
  /** latestPrice × sharesOutstanding. Null when either is null. */
  marketCap:         number | null;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Sum an array of nullable numbers.
 * Returns null if the array is empty OR if any element is null/undefined.
 * Strict: a missing value in any quarter makes the TTM metric incomparable.
 */
function sumNullable(values: (number | null | undefined)[]): number | null {
  if (values.length === 0) return null;
  if (values.some((v) => v == null)) return null;
  return (values as number[]).reduce((a, b) => a + b, 0);
}

/**
 * Build one TTM window from aligned income and cash-flow row slices.
 * `incomeSlice` and `cfSlice` must each contain exactly 4 rows (or the
 * caller already decided the window is null and should not call this).
 * Individual metrics can still be null when EDGAR lacked the concept.
 */
function buildWindow(
  incomeSlice: IncomeRow[],
  cfSlice: (CashFlowRow | null)[],
): TtmWindow {
  const hasIncome = incomeSlice.length >= 4;
  const hasCf = cfSlice.length >= 4 && cfSlice.every((r) => r !== null);
  const cf = cfSlice as CashFlowRow[];

  return {
    revenue:         hasIncome ? sumNullable(incomeSlice.map((r) => r.revenue))         : null,
    costOfRevenue:   hasIncome ? sumNullable(incomeSlice.map((r) => r.costOfRevenue))   : null,
    grossProfit:     hasIncome ? sumNullable(incomeSlice.map((r) => r.grossProfit))     : null,
    operatingIncome: hasIncome ? sumNullable(incomeSlice.map((r) => r.operatingIncome)) : null,
    ebitda:          hasIncome ? sumNullable(incomeSlice.map((r) => r.ebitda))          : null,
    interestExpense: hasIncome ? sumNullable(incomeSlice.map((r) => r.interestExpense)) : null,
    netIncome:       hasIncome ? sumNullable(incomeSlice.map((r) => r.netIncome))       : null,
    epsDiluted:      hasIncome ? sumNullable(incomeSlice.map((r) => r.epsDiluted))      : null,

    operatingCashFlow:   hasCf ? sumNullable(cf.map((r) => r.operatingCashFlow))   : null,
    capitalExpenditures: hasCf ? sumNullable(cf.map((r) => r.capitalExpenditures)) : null,
    freeCashFlow:        hasCf ? sumNullable(cf.map((r) => r.freeCashFlow))        : null,
    dividendsPaid:       hasCf ? sumNullable(cf.map((r) => r.dividendsPaid))       : null,
  };
}

// ---------------------------------------------------------------------------
// Pure computation — call this when DB rows have already been fetched
// ---------------------------------------------------------------------------

/**
 * Build TtmMetrics from pre-fetched, pre-sorted rows.
 *
 * @param incomeRows   Quarterly income rows, sorted DESC by period_end
 * @param balanceRows  Quarterly balance sheet rows, sorted DESC by period_end
 * @param cashFlowRows Quarterly cash flow rows, sorted DESC by period_end
 * @param latestPrice  Most recent close price (null if no price data)
 * @param sharesOutstanding From securities table (null until refresh-prices runs)
 */
export function buildTtmMetrics(
  ticker: string,
  incomeRows: IncomeRow[],
  balanceRows: BalanceRow[],
  cashFlowRows: CashFlowRow[],
  latestPrice: number | null,
  sharesOutstanding: number | null,
): TtmMetrics {
  const quartersAvailable = incomeRows.length;
  const completeness = Math.min(quartersAvailable, 4) / 4;

  // Cash flow rows indexed by period_end for period-aligned lookup.
  // Ensures a given window always sums the same calendar quarters across
  // income and cash flow statements.
  const cfByPeriod = new Map(cashFlowRows.map((r) => [r.periodEnd, r]));

  function cfSliceForIncome(slice: IncomeRow[]): (CashFlowRow | null)[] {
    return slice.map((r) => cfByPeriod.get(r.periodEnd) ?? null);
  }

  // Window slices (income rows ordered DESC, so slice(0,4) = most recent 4)
  const w0 = incomeRows.slice(0, 4);   // Q1–Q4
  const w1 = incomeRows.slice(4, 8);   // Q5–Q8
  const w2 = incomeRows.slice(8, 12);  // Q9–Q12

  const current = buildWindow(w0, cfSliceForIncome(w0));
  const priorYear = w1.length >= 4 ? buildWindow(w1, cfSliceForIncome(w1)) : null;
  const threeYearAgo = w2.length >= 4 ? buildWindow(w2, cfSliceForIncome(w2)) : null;

  // Balance sheet: most recent quarterly snapshot that actually carries balance
  // data. Some rows are stub entries keyed only to the SEC filing's cover-page
  // share-count date (sharesOutstandingCover), which lands a few weeks after the
  // real period end and would otherwise win "most recent by period_end" while
  // leaving every other field null. Skip those and take the first row with real
  // financials.
  const bs =
    balanceRows.find(
      (r) => r.totalAssets != null || r.totalEquity != null || r.currentAssets != null,
    ) ?? null;

  const marketCap =
    latestPrice != null && sharesOutstanding != null
      ? latestPrice * sharesOutstanding
      : null;

  return {
    ticker,
    quartersAvailable,
    completeness,

    current,
    priorYear,
    threeYearAgo,

    totalAssets:            bs?.totalAssets            ?? null,
    currentAssets:          bs?.currentAssets          ?? null,
    cashAndEquivalents:     bs?.cashAndEquivalents     ?? null,
    totalLiabilities:       bs?.totalLiabilities       ?? null,
    currentLiabilities:     bs?.currentLiabilities     ?? null,
    totalDebt:              bs?.totalDebt              ?? null,
    longTermDebt:           bs?.longTermDebt           ?? null,
    totalEquity:            bs?.totalEquity            ?? null,
    tangibleBookValue:      bs?.tangibleBookValue      ?? null,
    goodwillAndIntangibles: bs?.goodwillAndIntangibles ?? null,

    quarterlyRevenue: incomeRows.slice(0, 8).map((r) => r.revenue ?? null),

    latestPrice,
    sharesOutstanding,
    marketCap,
  };
}

// ---------------------------------------------------------------------------
// DB-connected convenience function — single ticker
// Use buildTtmMetrics directly in compute-scores.ts after bulk-fetching rows.
// ---------------------------------------------------------------------------

const MAX_QUARTERS = 16; // covers current + priorYear + threeYearAgo + 1 spare window

export async function computeTtm(ticker: string): Promise<TtmMetrics> {
  const [incomeRows, balanceRows, cashFlowRows, priceRows, secRows] =
    await Promise.all([
      db
        .select()
        .from(incomeStatements)
        .where(
          and(
            eq(incomeStatements.ticker, ticker),
            eq(incomeStatements.periodType, "quarterly"),
          ),
        )
        .orderBy(desc(incomeStatements.periodEnd))
        .limit(MAX_QUARTERS),

      db
        .select()
        .from(balanceSheets)
        .where(
          and(
            eq(balanceSheets.ticker, ticker),
            eq(balanceSheets.periodType, "quarterly"),
          ),
        )
        .orderBy(desc(balanceSheets.periodEnd))
        .limit(4), // headroom for buildTtmMetrics to skip cover-page-only stub rows

      db
        .select()
        .from(cashFlows)
        .where(
          and(
            eq(cashFlows.ticker, ticker),
            eq(cashFlows.periodType, "quarterly"),
          ),
        )
        .orderBy(desc(cashFlows.periodEnd))
        .limit(MAX_QUARTERS),

      db
        .select({ close: prices.close })
        .from(prices)
        .where(eq(prices.ticker, ticker))
        .orderBy(desc(prices.date))
        .limit(1),

      db
        .select({ sharesOutstanding: securities.sharesOutstanding })
        .from(securities)
        .where(eq(securities.ticker, ticker))
        .limit(1),
    ]);

  return buildTtmMetrics(
    ticker,
    incomeRows,
    balanceRows,
    cashFlowRows,
    priceRows[0]?.close ?? null,
    secRows[0]?.sharesOutstanding ?? null,
  );
}
