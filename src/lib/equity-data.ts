/**
 * Server-side data fetching for equity detail, search, and screener.
 *
 * Used by both server-component pages (direct import) and API routes.
 * All functions require a server context — never import in client components.
 */

import { and, desc, eq, ilike, inArray, or } from "drizzle-orm";
import { getHistoricalPrices, getQuote } from "@/lib/yahoo-finance";
import { db } from "@/lib/db/client";
import { securities, prices, factorScores } from "@/lib/db/schema";
import {
  FACTOR_DEFINITIONS,
  METRIC_DEFINITIONS,
  metricsForFactor,
  type FactorKey,
  type MetricKey,
} from "@/lib/factors/definitions";
import { generateNarrative } from "@/lib/factors/narrative";
import type { EquityDetail, FactorScore, PeerGroup, SizeBucket, SubScore } from "@/lib/types";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const FACTOR_KEYS: FactorKey[] = [
  "value", "quality", "growth", "momentum", "financial_health",
];

function peerLabel(sector: string | null, size: string | null): string {
  if (!sector) return "Unknown Sector";
  if (!size || size === "all") return `${sector}`;
  const sized = size.charAt(0).toUpperCase() + size.slice(1);
  return `${sized}-Cap ${sector}`;
}

/** Format a metric raw value for display (e.g. "33.2×", "47.9%", "1.07"). */
function fmtMetric(metric: string, value: number | null): string | null {
  if (value == null) return null;
  const pctMetrics = new Set([
    "gross_margin", "operating_margin", "net_profit_margin",
    "roic", "roe", "rote", "revenue_stability",
    "revenue_growth_yoy", "eps_growth_yoy", "fcf_growth_yoy", "revenue_cagr_3yr",
    "return_12_1", "return_3_1", "trend_consistency",
  ]);
  const plainMetrics = new Set(["current_ratio", "momentum_risk_adjusted"]);
  if (pctMetrics.has(metric)) return `${(value * 100).toFixed(1)}%`;
  if (plainMetrics.has(metric)) return value.toFixed(2);
  return `${value.toFixed(1)}×`;
}

type StoredSubScore = {
  rawValue:   number | null;
  percentile: number | null;
  peerMedian: number | null;
  available:  boolean;
};

function buildFactorScore(
  factorKey: FactorKey,
  row: typeof factorScores.$inferSelect,
  gicsSectorCode: number | null,
): FactorScore {
  const stored = (row.subScores ?? {}) as Record<string, StoredSubScore>;
  const metrics = metricsForFactor(factorKey, gicsSectorCode);

  const subScores: SubScore[] = metrics.map((metric) => {
    const s = stored[metric];
    const def = METRIC_DEFINITIONS[metric];
    return {
      metricKey:         metric,
      label:             def.label,
      rawValue:          s?.rawValue ?? null,
      rawDisplay:        fmtMetric(metric, s?.rawValue ?? null),
      peerMedian:        s?.peerMedian ?? null,
      peerMedianDisplay: fmtMetric(metric, s?.peerMedian ?? null),
      percentile:        s?.percentile ?? null,
      available:         s?.available ?? false,
      betterIs:          def.betterIs as "higher" | "lower",
    };
  });

  // Rebuild the SubScore map for generateNarrative (it expects the normalize.ts SubScore type)
  const subScoreMap: Partial<Record<MetricKey, {
    rawValue: number | null; percentile: number | null;
    peerMedian: number | null; available: boolean;
  }>> = Object.fromEntries(
    metrics.map((m) => [m, {
      rawValue:   stored[m]?.rawValue   ?? null,
      percentile: stored[m]?.percentile ?? null,
      peerMedian: stored[m]?.peerMedian ?? null,
      available:  stored[m]?.available  ?? false,
    }]),
  );

  const narrative = generateNarrative({
    ticker:       row.ticker ?? "",
    factorKey,
    factorLabel:  FACTOR_DEFINITIONS[factorKey].label,
    score:        row.score,
    completeness: row.completeness ?? 0,
    peerN:        row.peerN ?? 1,
    peerSector:   row.peerSector ?? "",
    peerSize:     row.peerSize ?? "all",
    subScores:    subScoreMap as Parameters<typeof generateNarrative>[0]["subScores"],
  }) ?? "";

  return {
    factor:       factorKey,
    label:        FACTOR_DEFINITIONS[factorKey].label,
    score:        row.score,
    completeness: row.completeness ?? 0,
    peerN:        row.peerN ?? 1,
    subScores,
    narrative,
  };
}

function emptyFactorScore(factorKey: FactorKey): FactorScore {
  return {
    factor:       factorKey,
    label:        FACTOR_DEFINITIONS[factorKey].label,
    score:        null,
    completeness: 0,
    peerN:        0,
    subScores:    [],
    narrative:    "",
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Full equity detail for a single ticker. Returns null if ticker is not found. */
export async function getEquityDetail(ticker: string): Promise<EquityDetail | null> {
  const tickerUp = ticker.toUpperCase();

  // Security row
  const [sec] = await db
    .select()
    .from(securities)
    .where(and(eq(securities.ticker, tickerUp), eq(securities.isActive, true)));

  if (!sec) return null;

  // Latest factor scores
  const [latestDateRow] = await db
    .select({ computedDate: factorScores.computedDate })
    .from(factorScores)
    .where(eq(factorScores.ticker, tickerUp))
    .orderBy(desc(factorScores.computedDate))
    .limit(1);

  let scoreRows: (typeof factorScores.$inferSelect)[] = [];
  if (latestDateRow?.computedDate) {
    scoreRows = await db
      .select()
      .from(factorScores)
      .where(and(
        eq(factorScores.ticker, tickerUp),
        eq(factorScores.computedDate, latestDateRow.computedDate),
      ));
  }

  // Build factors map
  const scoreByFactor = new Map(scoreRows.map((r) => [r.factor as FactorKey, r]));
  const factors = Object.fromEntries(
    FACTOR_KEYS.map((key) => {
      const row = scoreByFactor.get(key);
      const score = row
        ? buildFactorScore(key, row, sec.gicsSectorCode ?? null)
        : emptyFactorScore(key);
      return [key, score];
    }),
  ) as Record<FactorKey, FactorScore>;

  // Peer group (from any score row; all factors share the same peer pool for a ticker)
  const anyRow = scoreRows[0];
  const effectivePeerSector = anyRow?.peerSector ?? sec.gicsSector ?? "";
  const effectivePeerSize   = anyRow?.peerSize   ?? sec.sizeBucket ?? "all";
  const peerGroup: PeerGroup = {
    gicsSector:  effectivePeerSector,
    sizeBucket:  effectivePeerSize as SizeBucket | "all",
    label:       peerLabel(effectivePeerSector, effectivePeerSize),
    memberCount: anyRow?.peerN ?? 0,
  };

  // Historical prices + a quote derived from the same Yahoo Finance request (one
  // request in the common case). Only fall back to a standalone getQuote() call
  // when the chart response's meta didn't carry enough to derive a quote.
  const { points: history, quote: chartQuote } = await getHistoricalPrices(tickerUp);
  const quote = chartQuote ?? (await getQuote(tickerUp));

  // `history` is ascending; mirror the old ~270-trading-day window (≈400 calendar days)
  const recent = history.slice(-270);
  const latestClose = recent.length > 0 ? recent[recent.length - 1].close : null;
  const prevClose    = recent.length > 1 ? recent[recent.length - 2].close : null;

  // Quote takes priority; fall back to the historical series on quote failure —
  // both sources are Yahoo Finance, so header and chart stay internally consistent.
  const currentPrice = quote?.price ?? latestClose ?? 0;
  const priceChangePct = quote
    ? quote.changePct
    : latestClose != null && prevClose != null && prevClose !== 0
      ? ((latestClose - prevClose) / prevClose) * 100
      : 0;

  // ~52 weekly data points for header sparkline (every 5th day counting back from
  // the most recent, oldest-first) — same sampling as before, now Yahoo-sourced.
  const last260 = recent.slice(-260);
  const sparkline: number[] = [];
  for (let i = last260.length - 1; i >= 0; i -= 5) sparkline.push(last260[i].close);
  sparkline.reverse();

  const sharesOut  = sec.sharesOutstanding ?? null;
  const marketCap  = currentPrice && sharesOut ? currentPrice * sharesOut : 0;

  return {
    ticker:         tickerUp,
    name:           sec.name,
    exchange:       sec.exchange ?? "",
    gicsSector:     sec.gicsSector ?? "",
    sizeBucket:     (sec.sizeBucket ?? "large") as SizeBucket,
    price:          currentPrice,
    priceChangePct,
    priceSeries:    sparkline,
    marketCap,
    peerGroup,
    lastUpdated:    latestDateRow?.computedDate ?? new Date().toISOString().slice(0, 10),
    factors,
  };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export interface EquitySummary {
  ticker:     string;
  name:       string;
  gicsSector: string | null;
  peerLabel:  string;
}

/** Autocomplete search — returns up to `limit` matches by ticker prefix or name substring. */
export async function searchEquities(
  q: string,
  limit = 10,
): Promise<EquitySummary[]> {
  const trimmed = q.trim();
  if (!trimmed) {
    // No query → return the first N active tickers (alphabetically)
    const rows = await db
      .select({ ticker: securities.ticker, name: securities.name, gicsSector: securities.gicsSector, sizeBucket: securities.sizeBucket })
      .from(securities)
      .where(eq(securities.isActive, true))
      .orderBy(securities.ticker)
      .limit(limit);
    return rows.map((r) => ({
      ticker:     r.ticker,
      name:       r.name,
      gicsSector: r.gicsSector,
      peerLabel:  peerLabel(r.gicsSector, r.sizeBucket),
    }));
  }

  const rows = await db
    .select({ ticker: securities.ticker, name: securities.name, gicsSector: securities.gicsSector, sizeBucket: securities.sizeBucket })
    .from(securities)
    .where(and(
      eq(securities.isActive, true),
      or(
        ilike(securities.ticker, `${trimmed}%`),
        ilike(securities.name, `%${trimmed}%`),
      ),
    ))
    .orderBy(securities.ticker)
    .limit(limit);

  return rows.map((r) => ({
    ticker:     r.ticker,
    name:       r.name,
    gicsSector: r.gicsSector,
    peerLabel:  peerLabel(r.gicsSector, r.sizeBucket),
  }));
}

// ---------------------------------------------------------------------------
// Screener
// ---------------------------------------------------------------------------

export interface ScreenerEntry {
  ticker:     string;
  name:       string;
  gicsSector: string | null;
  sizeBucket: string | null;
  marketCap:  number | null;
  price:      number | null;
  scores:     Partial<Record<FactorKey, { score: number | null; completeness: number }>>;
}

export interface ScreenerResult {
  companies: ScreenerEntry[];
  page:      number;
  pageSize:  number;
  total:     number;
}

// ---------------------------------------------------------------------------
// Market Rankings
// ---------------------------------------------------------------------------

export interface RankingEntry {
  ticker:         string;
  name:           string;
  compositeScore: number;  // mean of non-null factor scores (0–100)
}

export interface MarketRankings {
  top:    RankingEntry[];  // top n by composite score, descending
  bottom: RankingEntry[];  // bottom n by composite score, ascending (lowest first)
  asOf:   string;          // ISO date the scores were computed
}

/** Paginated screener — returns companies with their latest factor scores. */
export async function getScreener(params: {
  sector?:  string;
  size?:    string;
  sort?:    FactorKey;
  page?:    number;
  pageSize?: number;
}): Promise<ScreenerResult> {
  const page     = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(50, Math.max(1, params.pageSize ?? 20));
  const offset   = (page - 1) * pageSize;

  const today = new Date().toISOString().slice(0, 10);

  // Latest computed date (across any ticker, for simplicity)
  const [latestRow] = await db
    .select({ computedDate: factorScores.computedDate })
    .from(factorScores)
    .orderBy(desc(factorScores.computedDate))
    .limit(1);

  const latestDate = latestRow?.computedDate ?? today;

  // Get all score rows for the latest date
  const allScores = await db
    .select({
      ticker:       factorScores.ticker,
      factor:       factorScores.factor,
      score:        factorScores.score,
      completeness: factorScores.completeness,
    })
    .from(factorScores)
    .where(eq(factorScores.computedDate, latestDate));

  // Group scores by ticker
  const scoresByTicker = new Map<string, Partial<Record<FactorKey, { score: number | null; completeness: number }>>>();
  for (const row of allScores) {
    if (!row.ticker) continue;
    const map = scoresByTicker.get(row.ticker) ?? {};
    map[row.factor as FactorKey] = { score: row.score, completeness: row.completeness ?? 0 };
    scoresByTicker.set(row.ticker, map);
  }

  // Load matching securities
  const conditions = [eq(securities.isActive, true)];
  if (params.sector) conditions.push(eq(securities.gicsSector, params.sector));
  if (params.size)   conditions.push(eq(securities.sizeBucket, params.size));

  const allSecs = await db
    .select({
      ticker:            securities.ticker,
      name:              securities.name,
      gicsSector:        securities.gicsSector,
      sizeBucket:        securities.sizeBucket,
      sharesOutstanding: securities.sharesOutstanding,
    })
    .from(securities)
    .where(and(...conditions))
    .orderBy(securities.ticker);

  // Latest close per ticker (DISTINCT ON leverages the (ticker, date DESC) index)
  const latestPrices = new Map<string, number>();
  const pRows = await db
    .selectDistinctOn([prices.ticker], { ticker: prices.ticker, close: prices.close })
    .from(prices)
    .orderBy(prices.ticker, desc(prices.date));
  for (const r of pRows) {
    if (r.ticker && r.close != null) latestPrices.set(r.ticker, r.close);
  }

  // Build entries
  const entries: ScreenerEntry[] = allSecs.map((s) => {
    const price = latestPrices.get(s.ticker) ?? null;
    const mc    = price != null && s.sharesOutstanding ? price * s.sharesOutstanding : null;
    return {
      ticker:     s.ticker,
      name:       s.name,
      gicsSector: s.gicsSector,
      sizeBucket: s.sizeBucket,
      marketCap:  mc,
      price,
      scores:     scoresByTicker.get(s.ticker) ?? {},
    };
  });

  // Sort by factor score if requested
  const sortKey = params.sort;
  if (sortKey) {
    entries.sort((a, b) => {
      const sa = a.scores[sortKey]?.score ?? -Infinity;
      const sb = b.scores[sortKey]?.score ?? -Infinity;
      return sb - sa;
    });
  }

  const total = entries.length;
  const companies = entries.slice(offset, offset + pageSize);

  return { companies, page, pageSize, total };
}

/**
 * Returns the top-n and bottom-n companies by composite score (equal-weighted
 * mean of all available factor scores). Computation is server-side only.
 */
export async function getMarketRankings(n = 10): Promise<MarketRankings> {
  // Latest computed date
  const [latestRow] = await db
    .select({ computedDate: factorScores.computedDate })
    .from(factorScores)
    .orderBy(desc(factorScores.computedDate))
    .limit(1);

  const asOf = latestRow?.computedDate ?? new Date().toISOString().slice(0, 10);

  // All factor scores for that date (only need ticker + score)
  const scoreRows = await db
    .select({ ticker: factorScores.ticker, score: factorScores.score })
    .from(factorScores)
    .where(eq(factorScores.computedDate, asOf));

  // Aggregate per ticker: sum non-null scores, count contributors
  const agg = new Map<string, { sum: number; count: number }>();
  for (const row of scoreRows) {
    if (!row.ticker || row.score == null) continue;
    const cur = agg.get(row.ticker) ?? { sum: 0, count: 0 };
    cur.sum   += row.score;
    cur.count += 1;
    agg.set(row.ticker, cur);
  }

  // Build ranked list sorted descending by composite score
  const ranked = [...agg.entries()]
    .filter(([, { count }]) => count >= 4)
    .map(([ticker, { sum, count }]) => ({ ticker, compositeScore: sum / count }))
    .sort((a, b) => b.compositeScore - a.compositeScore);

  if (ranked.length === 0) return { top: [], bottom: [], asOf };

  const topN    = ranked.slice(0, n);
  // Bottom n: last n entries of the desc-sorted array, reversed to ascending order
  const bottomN = ranked.slice(-n).reverse();

  // Fetch names for the tickers we need
  const neededTickers = [...new Set([...topN, ...bottomN].map((r) => r.ticker))];
  const nameRows = await db
    .select({ ticker: securities.ticker, name: securities.name })
    .from(securities)
    .where(inArray(securities.ticker, neededTickers));
  const nameMap = new Map(nameRows.map((r) => [r.ticker, r.name]));

  const toEntry = ({ ticker, compositeScore }: { ticker: string; compositeScore: number }): RankingEntry => ({
    ticker,
    name:           nameMap.get(ticker) ?? ticker,
    compositeScore,
  });

  return { top: topN.map(toEntry), bottom: bottomN.map(toEntry), asOf };
}
