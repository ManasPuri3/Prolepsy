/**
 * Daily factor score computation.
 *
 * Fetches TTM data and price history for all active tickers, computes raw
 * metrics, resolves peer pools, normalizes metrics within each pool, and
 * upserts factor_scores for today's date.
 *
 * Run after refresh-prices.ts so market caps and size buckets are current.
 *
 * Usage: npx tsx scripts/compute-scores.ts
 */

import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db, sql as pgClient } from "@/lib/db/client";
import {
  securities,
  prices,
  incomeStatements,
  balanceSheets,
  cashFlows,
  factorScores,
} from "@/lib/db/schema";
import { buildTtmMetrics } from "@/lib/factors/ttm";
import { computeRawMetrics, type RawMetrics, type PricePoint } from "@/lib/factors/raw-metrics";
import { resolvePeerPool, type SizeBucket } from "@/lib/factors/peers";
import { computeAllFactors } from "@/lib/factors/scores";
import type { FactorKey } from "@/lib/factors/definitions";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const INCOME_QUARTER_LIMIT = 16;
const PRICE_LOOKBACK_DAYS  = 400; // covers 253 trading days + weekends/holidays
const BATCH_SIZE           = 100; // tickers per bulk DB fetch round-trip
const TODAY = new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function chunk<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
  return chunks;
}

// ---------------------------------------------------------------------------
// Step 1: Load universe
// ---------------------------------------------------------------------------

type Security = {
  ticker:            string;
  gicsSector:        string | null;
  gicsSectorCode:    number | null;
  sizeBucket:        string | null;
  sharesOutstanding: number | null;
};

async function loadSecurities(): Promise<Security[]> {
  return db
    .select({
      ticker:            securities.ticker,
      gicsSector:        securities.gicsSector,
      gicsSectorCode:    securities.gicsSectorCode,
      sizeBucket:        securities.sizeBucket,
      sharesOutstanding: securities.sharesOutstanding,
    })
    .from(securities)
    .where(eq(securities.isActive, true));
}

// ---------------------------------------------------------------------------
// Step 2: Bulk-fetch financial rows for a batch of tickers
// ---------------------------------------------------------------------------

type IncomeRow   = typeof incomeStatements.$inferSelect;
type BalanceRow  = typeof balanceSheets.$inferSelect;
type CashFlowRow = typeof cashFlows.$inferSelect;

async function fetchFundamentals(tickers: string[]): Promise<{
  incomeMap:    Map<string, IncomeRow[]>;
  balanceMap:   Map<string, BalanceRow[]>;
  cashFlowMap:  Map<string, CashFlowRow[]>;
}> {
  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - 5);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  const [incomeRows, balanceRows, cfRows] = await Promise.all([
    db
      .select()
      .from(incomeStatements)
      .where(
        and(
          inArray(incomeStatements.ticker, tickers),
          eq(incomeStatements.periodType, "quarterly"),
          gte(incomeStatements.periodEnd, cutoffStr),
        ),
      )
      .orderBy(incomeStatements.ticker, desc(incomeStatements.periodEnd)),

    db
      .select()
      .from(balanceSheets)
      .where(
        and(
          inArray(balanceSheets.ticker, tickers),
          eq(balanceSheets.periodType, "quarterly"),
          gte(balanceSheets.periodEnd, cutoffStr),
        ),
      )
      .orderBy(balanceSheets.ticker, desc(balanceSheets.periodEnd)),

    db
      .select()
      .from(cashFlows)
      .where(
        and(
          inArray(cashFlows.ticker, tickers),
          eq(cashFlows.periodType, "quarterly"),
          gte(cashFlows.periodEnd, cutoffStr),
        ),
      )
      .orderBy(cashFlows.ticker, desc(cashFlows.periodEnd)),
  ]);

  const incomeMap   = new Map<string, IncomeRow[]>();
  const balanceMap  = new Map<string, BalanceRow[]>();
  const cashFlowMap = new Map<string, CashFlowRow[]>();

  for (const r of incomeRows) {
    const arr = incomeMap.get(r.ticker!) ?? [];
    if (arr.length < INCOME_QUARTER_LIMIT) { arr.push(r); incomeMap.set(r.ticker!, arr); }
  }
  for (const r of balanceRows) {
    if (!balanceMap.has(r.ticker!)) balanceMap.set(r.ticker!, []);
    balanceMap.get(r.ticker!)!.push(r);
  }
  for (const r of cfRows) {
    const arr = cashFlowMap.get(r.ticker!) ?? [];
    arr.push(r);
    cashFlowMap.set(r.ticker!, arr);
  }

  return { incomeMap, balanceMap, cashFlowMap };
}

// ---------------------------------------------------------------------------
// Step 3: Bulk-fetch price history for a batch of tickers
// ---------------------------------------------------------------------------

async function fetchPriceHistory(
  tickers: string[],
): Promise<Map<string, PricePoint[]>> {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - PRICE_LOOKBACK_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  const rows = await db
    .select({ ticker: prices.ticker, date: prices.date, close: prices.close })
    .from(prices)
    .where(and(inArray(prices.ticker, tickers), gte(prices.date, cutoffStr)))
    .orderBy(prices.ticker, desc(prices.date));

  const map = new Map<string, PricePoint[]>();
  for (const r of rows) {
    if (r.ticker == null || r.close == null) continue;
    const arr = map.get(r.ticker) ?? [];
    arr.push({ date: r.date, close: r.close });
    map.set(r.ticker, arr);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Step 4: Upsert factor_scores
// ---------------------------------------------------------------------------

type ScoreRow = {
  ticker:       string;
  computedDate: string;
  factor:       FactorKey;
  score:        number | null;
  completeness: number;
  peerSector:   string;
  peerSize:     string;   // 'large' | 'mid' | 'small' | 'all'
  peerN:        number;
  subScores:    unknown;
};

async function upsertScores(rows: ScoreRow[]): Promise<void> {
  if (rows.length === 0) return;
  for (const batch of chunk(rows, 200)) {
    await db
      .insert(factorScores)
      .values(batch)
      .onConflictDoUpdate({
        target: [factorScores.ticker, factorScores.computedDate, factorScores.factor],
        set: {
          score:        sql`excluded.score`,
          completeness: sql`excluded.completeness`,
          peerSector:   sql`excluded.peer_sector`,
          peerSize:     sql`excluded.peer_size`,
          peerN:        sql`excluded.peer_n`,
          subScores:    sql`excluded.sub_scores`,
        },
      });
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`\ncompute-scores — ${TODAY}\n`);

  // ── Step 1: Universe ──────────────────────────────────────────────────────
  const allSecurities = await loadSecurities();
  const activeTickers = allSecurities.map((s) => s.ticker);
  console.log(`Securities: ${activeTickers.length} active`);

  const secMap = new Map(allSecurities.map((s) => [s.ticker, s]));

  // ── Step 2 & 3: Fetch all data in batches, compute raw metrics ────────────
  const allRawMetrics = new Map<string, RawMetrics | null>();
  const missingTickers: string[] = [];

  let processed = 0;
  for (const batchTickers of chunk(activeTickers, BATCH_SIZE)) {
    const [{ incomeMap, balanceMap, cashFlowMap }, priceMap] = await Promise.all([
      fetchFundamentals(batchTickers),
      fetchPriceHistory(batchTickers),
    ]);

    for (const ticker of batchTickers) {
      const sec          = secMap.get(ticker)!;
      const incomeRows   = incomeMap.get(ticker)   ?? [];
      const balanceRows  = balanceMap.get(ticker)  ?? [];
      const cashFlowRows = cashFlowMap.get(ticker) ?? [];
      const tickerPrices = priceMap.get(ticker)    ?? [];

      const ttm = buildTtmMetrics(
        ticker,
        incomeRows,
        balanceRows,
        cashFlowRows,
        tickerPrices[0]?.close ?? null,
        sec.sharesOutstanding,
      );

      if (ttm.completeness < 1) {
        missingTickers.push(ticker);
        allRawMetrics.set(ticker, null);
        continue;
      }

      allRawMetrics.set(ticker, computeRawMetrics(ttm, tickerPrices));
    }

    processed += batchTickers.length;
    process.stdout.write(`\r  Raw metrics: ${processed}/${activeTickers.length} ...`);
  }
  process.stdout.write("\n");
  console.log(`  Missing TTM data: ${missingTickers.length} tickers`);

  // ── Step 4: Fill return_12_1_vs_sector ───────────────────────────────────
  const sectorReturn12Map = new Map<string, number[]>();
  for (const [ticker, rm] of allRawMetrics) {
    if (rm == null || rm.return_12_1 == null) continue;
    const sector = secMap.get(ticker)!.gicsSector;
    if (!sector) continue;
    const arr = sectorReturn12Map.get(sector) ?? [];
    arr.push(rm.return_12_1);
    sectorReturn12Map.set(sector, arr);
  }
  const sectorMedianMap = new Map<string, number | null>();
  for (const [sector, vals] of sectorReturn12Map) {
    sectorMedianMap.set(sector, median(vals));
  }
  for (const [ticker, rm] of allRawMetrics) {
    if (rm == null) continue;
    const sector = secMap.get(ticker)!.gicsSector;
    if (!sector) continue;
    const med = sectorMedianMap.get(sector) ?? null;
    rm.return_12_1_vs_sector =
      rm.return_12_1 != null && med != null ? rm.return_12_1 - med : null;
  }

  // ── Step 5: Resolve peer pools and compute factor scores ──────────────────
  // Collect candidates (active tickers with valid sector + size + raw metrics)
  const candidates = activeTickers
    .map((t) => secMap.get(t)!)
    .filter((s) => s.gicsSector && s.sizeBucket);

  // Group tickers by (sector, sizeBucket)
  const groupMap = new Map<string, string[]>();
  for (const ticker of activeTickers) {
    const sec = secMap.get(ticker)!;
    if (!sec.gicsSector || !sec.sizeBucket) continue;
    if (allRawMetrics.get(ticker) == null) continue;
    const key = `${sec.gicsSector}~${sec.sizeBucket}`;
    const arr = groupMap.get(key) ?? [];
    arr.push(ticker);
    groupMap.set(key, arr);
  }

  const scoreRows: ScoreRow[] = [];
  let poolsProcessed = 0;

  // Two data structures prevent duplicate scoring:
  //
  // poolResultsCache: keyed by `sector~usedSize`. When sector-all fallback is
  //   triggered by multiple size buckets (e.g. Utilities~mid and Utilities~small
  //   both fall back to Utilities~all), the percentile computation runs once and
  //   the result is reused for the second group.
  //
  // scoredTickers: tracks tickers that already received a score row. When a
  //   sector-all fallback pool is computed, its validPool contains ALL sector
  //   tickers (including those already scored in their own exact-match pool).
  //   We skip those to avoid duplicate (ticker, date, factor) rows, which
  //   PostgreSQL rejects with "ON CONFLICT DO UPDATE command cannot affect
  //   row a second time".
  const poolResultsCache = new Map<string, ReturnType<typeof computeAllFactors>>();
  const scoredTickers = new Set<string>();

  for (const [key, groupTickers] of groupMap) {
    const [sector, size] = key.split("~") as [string, SizeBucket];
    const { pool, usedSize } = resolvePeerPool(candidates, sector, size);

    // Full peer pool filtered to tickers with valid raw metrics.
    // Used for percentile computation — must include ALL sector members
    // when falling back, so that small-cap tickers are correctly ranked
    // against their larger-cap peers.
    const validPool = pool.filter((t) => allRawMetrics.get(t) != null);
    const poolKey = `${sector}~${usedSize}`;

    if (validPool.length === 0) continue;

    // Compute (or reuse cached) factor scores for the full pool.
    let poolResults = poolResultsCache.get(poolKey);
    if (!poolResults) {
      const sectorCode = secMap.get(validPool[0])?.gicsSectorCode ?? null;
      const poolMetrics = new Map<string, RawMetrics>(
        validPool.map((t) => [t, allRawMetrics.get(t)!]),
      );
      poolResults = computeAllFactors(sectorCode, poolMetrics);
      poolResultsCache.set(poolKey, poolResults);
      poolsProcessed++;
    }

    // Save scores only for tickers in this specific (sector, size) group
    // that haven't already been written. This prevents large-cap tickers
    // (scored in their exact-match pool) from being re-scored when a
    // smaller size bucket falls back to the sector-all pool.
    for (const ticker of groupTickers) {
      if (allRawMetrics.get(ticker) == null) continue;
      if (scoredTickers.has(ticker)) continue;

      const factorMap = poolResults.get(ticker);
      if (!factorMap) continue;

      for (const [factor, result] of factorMap) {
        scoreRows.push({
          ticker,
          computedDate: TODAY,
          factor,
          score:        result.score,
          completeness: result.completeness,
          peerSector:   sector,
          peerSize:     usedSize,
          peerN:        result.peerN,
          subScores:    result.subScores,
        });
      }
      scoredTickers.add(ticker);
    }
  }

  await upsertScores(scoreRows);

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log(`\nDone.`);
  console.log(`  Tickers scored:      ${activeTickers.length - missingTickers.length}`);
  console.log(`  Peer pools computed: ${poolsProcessed}`);
  console.log(`  Score rows upserted: ${scoreRows.length}`);
  console.log(`  Missing TTM:         ${missingTickers.length}`);

  const sectorCounts = new Map<string, { total: number; missing: number }>();
  for (const ticker of activeTickers) {
    const s = secMap.get(ticker)!.gicsSector ?? "(no sector)";
    const entry = sectorCounts.get(s) ?? { total: 0, missing: 0 };
    entry.total++;
    if (missingTickers.includes(ticker)) entry.missing++;
    sectorCounts.set(s, entry);
  }
  console.log("\nSector breakdown:");
  for (const [sector, c] of [...sectorCounts.entries()].sort()) {
    const pct = c.total > 0 ? ((c.missing / c.total) * 100).toFixed(0) : "0";
    console.log(
      `  ${sector.padEnd(40)} ${c.total - c.missing}/${c.total} scored  (${pct}% missing)`,
    );
  }
}

main()
  .catch(console.error)
  .finally(() => pgClient.end());
