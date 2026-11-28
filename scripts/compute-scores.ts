/**
 * Daily factor score computation — the only batch job in the price/scoring pipeline.
 *
 * For every active ticker: fetch ~5 years of daily history from Yahoo Finance (concurrency-
 * limited, retried on transient failures), compute raw metrics from that history plus DB-stored
 * fundamentals, resolve peer pools, normalize within each pool, and upsert factor_scores. Also
 * writes one daily price-snapshot row per successful ticker (the only remaining DB write of price
 * data in the app) so the screener stays fast without per-row live calls.
 *
 * A ticker whose Yahoo fetch fails (after retries) is excluded from *all* of today's writes —
 * no factor_scores row, no price snapshot — so it simply falls through to its last successful
 * day's data rather than being overwritten with nulls.
 *
 * Retention: after the upserts, factor_scores/prices rows older than RETENTION_DAYS are deleted
 * (each ticker's newest row is always kept) — see src/lib/db/retention.ts.
 *
 * Idempotent: every upsert is keyed so re-running this script (e.g. after a crash) is always
 * safe — that's the resume story; there's no separate checkpoint/resume state.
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
import { computeRawMetrics, momentumPriceSeries, referenceSessionDate, type RawMetrics, type PricePoint } from "@/lib/factors/raw-metrics";
import { resolvePeerPool, type SizeBucket } from "@/lib/factors/peers";
import { computeAllFactors } from "@/lib/factors/scores";
import { getHistoricalPrices, getSharesOutstanding, type YfPricePoint, type YfSplitEvent } from "@/lib/yahoo-finance";
import { acquireLock, releaseLock } from "./lock";
import type { FactorKey } from "@/lib/factors/definitions";
import { pruneHistory, RETENTION_DAYS } from "@/lib/db/retention";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const JOB_ID = "compute-scores";

const INCOME_QUARTER_LIMIT = 16;
const BATCH_SIZE           = 100; // tickers per bulk DB fetch round-trip (fundamentals)
const PRICE_CONCURRENCY    = 8;   // concurrent Yahoo Finance requests
const PRICE_RETRIES        = 3;   // per-ticker retry budget (1s/2s/4s backoff — see yahoo-finance.ts)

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

function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function sizeBucketFromMarketCap(marketCap: number): SizeBucket {
  if (marketCap >= 10_000_000_000) return "large";
  if (marketCap >= 2_000_000_000) return "mid";
  return "small";
}

function daysSince(isoDate: string): number {
  return (Date.now() - new Date(isoDate).getTime()) / (1000 * 60 * 60 * 24);
}

/** Run `fn` over `items` with at most `limit` in flight at once. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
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
// Step 2: Bulk-fetch financial rows for a batch of tickers (unchanged — DB-sourced)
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
// Step 3: Fetch price history from Yahoo Finance for the whole universe
// ---------------------------------------------------------------------------

type PriceFetchResult = {
  priceMap:       Map<string, PricePoint[]>;    // DESC by date — raw-metrics.ts convention
  latestPointMap: Map<string, YfPricePoint>;    // most recent point — market cap + snapshot write
  splitMap:       Map<string, YfSplitEvent[]>;  // splits within the fetched window, ascending
  failed:         Set<string>;
};

async function fetchAllPriceHistory(tickers: string[]): Promise<PriceFetchResult> {
  const priceMap       = new Map<string, PricePoint[]>();
  const latestPointMap = new Map<string, YfPricePoint>();
  const splitMap       = new Map<string, YfSplitEvent[]>();
  const failed         = new Set<string>();

  let done = 0;
  await mapWithConcurrency(tickers, PRICE_CONCURRENCY, async (ticker) => {
    const history = await getHistoricalPrices(ticker, { retries: PRICE_RETRIES });
    done++;
    if (done % 100 === 0 || done === tickers.length) {
      process.stdout.write(`\r  Price fetch: ${done}/${tickers.length} ...`);
    }

    if (history.points.length === 0) {
      failed.add(ticker);
      return;
    }

    // raw-metrics.ts expects DESC (index 0 = most recent)
    const descending: PricePoint[] = [...history.points]
      .reverse()
      .map((p) => ({ date: p.date, close: p.close }));
    priceMap.set(ticker, descending);
    latestPointMap.set(ticker, history.points[history.points.length - 1]);
    if (history.splits.length > 0) splitMap.set(ticker, history.splits);
  });
  process.stdout.write("\n");

  return { priceMap, latestPointMap, splitMap, failed };
}

/**
 * Fetch Yahoo Finance's live sharesOutstanding for `tickers` and write it to
 * `securities` under the same floor/relative-swing guards used by the EDGAR
 * sync. If `secMap` is passed, corrected values are also written into it in
 * place so already-loaded-into-memory downstream steps (size-bucket
 * reassignment, raw-metrics/TTM) see the correction without a re-read.
 */
async function applyYahooSharesFallback(
  tickers: string[],
  secMap?: Map<string, Security>,
): Promise<number> {
  if (tickers.length === 0) return 0;

  const currentShares = await pgClient<{ ticker: string; shares_outstanding: string | null }[]>`
    SELECT ticker, shares_outstanding::text FROM securities WHERE ticker = ANY(${tickers})
  `;
  const currentMap = new Map(
    currentShares.map((r) => [r.ticker, r.shares_outstanding ? Number(r.shares_outstanding) : null]),
  );

  const yahooResults = await mapWithConcurrency(tickers, PRICE_CONCURRENCY, async (ticker) => {
    const shares = await getSharesOutstanding(ticker, { retries: PRICE_RETRIES });
    return { ticker, shares };
  });

  let updated = 0;
  for (const { ticker, shares } of yahooResults) {
    if (shares == null || shares < 1_000_000) continue;
    const prior = currentMap.get(ticker) ?? null;
    if (prior != null && (shares < prior * 0.1 || shares > prior * 10)) continue; // same relative guard as EDGAR sync
    if (prior === shares) continue;
    await pgClient`UPDATE securities SET shares_outstanding = ${shares} WHERE ticker = ${ticker}`;
    const sec = secMap?.get(ticker);
    if (sec) sec.sharesOutstanding = shares;
    updated++;
  }
  return updated;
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
// Step 5: Upsert today's price snapshot (only tickers with a successful Yahoo fetch)
// ---------------------------------------------------------------------------

type PriceSnapshotRow = {
  ticker:   string;
  date:     string;
  open:     number | null;
  high:     number | null;
  low:      number | null;
  close:    number;
  adjClose: number; // already adjusted — see yahoo-finance.ts
  volume:   number | null;
};

async function upsertPriceSnapshots(rows: PriceSnapshotRow[]): Promise<void> {
  if (rows.length === 0) return;
  for (const batch of chunk(rows, 500)) {
    await db
      .insert(prices)
      .values(batch)
      .onConflictDoUpdate({
        target: [prices.ticker, prices.date],
        set: {
          open:     sql`excluded.open`,
          high:     sql`excluded.high`,
          low:      sql`excluded.low`,
          close:    sql`excluded.close`,
          adjClose: sql`excluded.adj_close`,
          volume:   sql`excluded.volume`,
        },
      });
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  acquireLock(JOB_ID);
  const startedAt = Date.now();
  console.log(`\ncompute-scores — ${TODAY}\n`);

  // ── sharesOutstanding sync (was refresh-prices.ts step 1) ────────────────
  // Finnhub is gone; Yahoo quotes don't carry share counts either, so this still
  // comes from EDGAR data seeded by seed-fundamentals.ts.
  //
  // Two candidate sources, in preference order:
  //   1. balance_sheets.shares_outstanding_cover — the filing's cover-page share
  //      count, "as of" the filing date. Point-in-time, which is what market cap
  //      needs.
  //   2. income_statements.shares_diluted — weighted-average diluted shares over
  //      the reporting quarter. Correct for EPS, but understates share count for
  //      names with a large recent issuance (e.g. an all-stock acquisition closing
  //      near/after quarter-end) until the average "catches up" a quarter or two
  //      later — this is how Coeur Mining (CDE) showed a ~30% understated market
  //      cap after its SilverCrest Metals acquisition. Used only when the cover
  //      figure isn't available, too stale, or fails the cross-check below. Also
  //      subject to the same 450-day absolute staleness cutoff as the cover
  //      concept (see below) — added after Coca-Cola Consolidated (COKE) was found
  //      carrying a 2019 share count into 2026 with no signal anything was stale.
  //
  // The cover-page concept turned out to need its own two guards, discovered by
  // spot-checking real tickers after the first rollout of this preference (both
  // caught before this code change went live in production):
  //   - Staleness: some filers simply stop tagging this exact dei concept for years
  //     (Mastercard's data on EDGAR stops in 2010) while continuing to file normally
  //     under a different tag/convention. Without a recency check, the "most recent"
  //     available fact could be over a decade old and get used as if current — the
  //     data alone gives no signal that anything is wrong. Anything older than 200
  //     days (over two full quarters of buffer past the ~90-day filing cadence) is
  //     treated as unavailable.
  //   - Cross-check against sharesDiluted: staleness alone doesn't catch a single bad
  //     *recent* filing (PTC Therapeutics' cover-page count dropped 10x in one
  //     quarter — real reverse split or a filer-side scale slip, indistinguishable
  //     from the data alone). Two independently-sourced concepts for the same
  //     underlying reality should stay within a wide but bounded band of each other;
  //     if they diverge by more than 5x, don't trust the cover figure over the
  //     already-validated diluted one.
  //
  // Sanity guards on top (data-integrity safety net, independent of edgar-client.ts's
  // own correctness): a single corrupted XBRL concept-resolution can otherwise
  // propagate straight through to market cap and size-bucket classification with no
  // signal that anything went wrong (this is exactly how Micron/SanDisk ended up
  // "small-cap" from a ~2M-share reading instead of ~1.1B). Two independent floors,
  // applied to whichever source wins:
  //   1. Absolute floor — no real S&P 1500 constituent has under 1M shares outstanding.
  //   2. Relative floor — a >10x swing from the last known-good value in one day is a
  //      parsing artifact, not a real corporate action (even large splits are ≤10:1).
  //      Only applies once a prior value exists; the first sync for a ticker has
  //      nothing to compare against and is checked by the absolute floor alone.
  //
  // A third source (Yahoo Finance quote) covers tickers where EDGAR has neither a
  // fresh cover-page nor a fresh diluted-share fact at all — see the Yahoo-fallback
  // block below this query for why and which tickers hit that gap.
  await pgClient`
    WITH cover AS (
      SELECT DISTINCT ON (ticker) ticker, shares_outstanding_cover AS shares
      FROM balance_sheets
      WHERE period_type = 'quarterly'
        AND shares_outstanding_cover IS NOT NULL
        AND shares_outstanding_cover > 0
        AND period_end >= CURRENT_DATE - INTERVAL '200 days'
      ORDER BY ticker, period_end DESC
    ),
    diluted AS (
      SELECT DISTINCT ON (ticker) ticker, shares_diluted AS shares
      FROM income_statements
      WHERE period_type = 'quarterly'
        AND shares_diluted IS NOT NULL
        AND shares_diluted > 0
        AND period_end >= CURRENT_DATE - INTERVAL '450 days'
      ORDER BY ticker, period_end DESC
    ),
    candidate AS (
      SELECT
        COALESCE(cover.ticker, diluted.ticker) AS ticker,
        CASE
          WHEN cover.shares IS NOT NULL AND diluted.shares IS NOT NULL
               AND cover.shares BETWEEN diluted.shares * 0.2 AND diluted.shares * 5
            THEN cover.shares
          WHEN cover.shares IS NOT NULL AND diluted.shares IS NULL
            THEN cover.shares
          ELSE diluted.shares
        END AS shares
      FROM cover FULL OUTER JOIN diluted ON cover.ticker = diluted.ticker
    )
    UPDATE securities s
    SET shares_outstanding = c.shares
    FROM candidate c
    WHERE s.ticker = c.ticker
      AND c.shares >= 1000000
      AND (
        s.shares_outstanding IS NULL
        OR (
          s.shares_outstanding != c.shares
          AND c.shares BETWEEN s.shares_outstanding * 0.1 AND s.shares_outstanding * 10
        )
      )
  `;
  console.log("sharesOutstanding synced from EDGAR");

  const rejectedShares = await pgClient<{ ticker: string; current: string | null; candidate: string }[]>`
    WITH cover AS (
      SELECT DISTINCT ON (ticker) ticker, shares_outstanding_cover AS shares
      FROM balance_sheets
      WHERE period_type = 'quarterly'
        AND shares_outstanding_cover IS NOT NULL
        AND shares_outstanding_cover > 0
        AND period_end >= CURRENT_DATE - INTERVAL '200 days'
      ORDER BY ticker, period_end DESC
    ),
    diluted AS (
      SELECT DISTINCT ON (ticker) ticker, shares_diluted AS shares
      FROM income_statements
      WHERE period_type = 'quarterly'
        AND shares_diluted IS NOT NULL
        AND shares_diluted > 0
        AND period_end >= CURRENT_DATE - INTERVAL '450 days'
      ORDER BY ticker, period_end DESC
    ),
    candidate AS (
      SELECT
        COALESCE(cover.ticker, diluted.ticker) AS ticker,
        CASE
          WHEN cover.shares IS NOT NULL AND diluted.shares IS NOT NULL
               AND cover.shares BETWEEN diluted.shares * 0.2 AND diluted.shares * 5
            THEN cover.shares
          WHEN cover.shares IS NOT NULL AND diluted.shares IS NULL
            THEN cover.shares
          ELSE diluted.shares
        END AS shares
      FROM cover FULL OUTER JOIN diluted ON cover.ticker = diluted.ticker
    )
    SELECT s.ticker, s.shares_outstanding::text AS current, c.shares::text AS candidate
    FROM securities s
    JOIN candidate c ON s.ticker = c.ticker
    WHERE s.is_active
      AND c.shares != COALESCE(s.shares_outstanding, -1)
      AND (
        c.shares < 1000000
        OR (
          s.shares_outstanding IS NOT NULL
          AND c.shares NOT BETWEEN s.shares_outstanding * 0.1 AND s.shares_outstanding * 10
        )
      )
  `;
  if (rejectedShares.length > 0) {
    console.log(
      `  Rejected ${rejectedShares.length} implausible shares_outstanding update(s) ` +
        `(kept prior value): ${rejectedShares.slice(0, 15).map((r) => r.ticker).join(", ")}` +
        `${rejectedShares.length > 15 ? ", ..." : ""}`,
    );
  }

  // ── sharesOutstanding: Yahoo Finance fallback for tickers EDGAR can't cover ──
  // Both EDGAR sources above (cover-page, diluted) are flat XBRL concept extraction
  // (see edgar-client.ts) that doesn't parse dimensional facts. Dual/multi-class
  // filers (Visa, Berkshire Hathaway, Coca-Cola Consolidated, Hershey, Constellation
  // Brands, ...) report these specific concepts split per share class rather than as
  // one aggregate, which reads to us as the concept having simply stopped — some end
  // up with shares_outstanding permanently NULL (excluded from scoring), others keep
  // a stale pre-split value for years (COKE carried a 2019, pre-5:1-split count into
  // 2026, showing as small-cap at a fake ~$1.7B market cap instead of its real ~$12B).
  //
  // Rather than teach edgar-client.ts to parse XBRL dimensions (a much larger, riskier
  // change touching every concept it resolves), fall back to Yahoo Finance's quote
  // sharesOutstanding — already the market-data source of record for this batch —
  // for just the tickers where EDGAR has nothing fresh from either source. Same floor
  // and relative-swing guards as the EDGAR sync apply before writing.
  const edgarGapTickers = await pgClient<{ ticker: string }[]>`
    SELECT s.ticker
    FROM securities s
    WHERE s.is_active
      AND NOT EXISTS (
        SELECT 1 FROM balance_sheets b
        WHERE b.ticker = s.ticker AND b.period_type = 'quarterly'
          AND b.shares_outstanding_cover IS NOT NULL AND b.shares_outstanding_cover > 0
          AND b.period_end >= CURRENT_DATE - INTERVAL '200 days'
      )
      AND NOT EXISTS (
        SELECT 1 FROM income_statements i
        WHERE i.ticker = s.ticker AND i.period_type = 'quarterly'
          AND i.shares_diluted IS NOT NULL AND i.shares_diluted > 0
          AND i.period_end >= CURRENT_DATE - INTERVAL '450 days'
      )
  `;

  if (edgarGapTickers.length > 0) {
    const tickers = edgarGapTickers.map((r) => r.ticker);
    const updated = await applyYahooSharesFallback(tickers);
    console.log(
      `  Yahoo fallback: ${updated}/${tickers.length} shares_outstanding filled/corrected ` +
        `for tickers with no fresh EDGAR share data (${tickers.join(", ")})`,
    );
  }

  // ── Step 1: Universe ──────────────────────────────────────────────────────
  const allSecurities = await loadSecurities();
  const activeTickers = allSecurities.map((s) => s.ticker);
  console.log(`Securities: ${activeTickers.length} active`);

  const secMap = new Map(allSecurities.map((s) => [s.ticker, s]));

  // ── Step 3: Price history from Yahoo Finance (whole universe up front) ────
  console.log(`Fetching price history (concurrency ${PRICE_CONCURRENCY}, retries ${PRICE_RETRIES})...`);
  const { priceMap, latestPointMap, splitMap, failed: failedTickers } = await fetchAllPriceHistory(activeTickers);
  console.log(`  Succeeded: ${activeTickers.length - failedTickers.size}  Failed: ${failedTickers.size}`);

  // ── sharesOutstanding: Yahoo Finance fallback for a recent stock split ────
  // A split can land between a company's last EDGAR filing (which the sync above
  // already treats as "fresh") and today, and Yahoo's price is always already
  // split-adjusted — pairing a pre-split EDGAR share count with an already-
  // adjusted price silently understates market cap by the split ratio. Caught via
  // Mueller Industries (MLI): a 2:1 split on 2026-07-01 wasn't reflected until its
  // next quarterly filing, understating its market cap by exactly 2x in the
  // meantime. `events: "split"` comes free on the price-history request above, so
  // this only costs an extra Yahoo call for tickers that actually had one.
  // 200-day window matches the cover-page staleness cutoff used above.
  const recentSplitTickers = [...splitMap.entries()]
    .filter(([, splits]) => splits.some((s) => daysSince(s.date) <= 200))
    .map(([ticker]) => ticker);
  if (recentSplitTickers.length > 0) {
    const updated = await applyYahooSharesFallback(recentSplitTickers, secMap);
    console.log(
      `  Yahoo fallback: ${updated}/${recentSplitTickers.length} shares_outstanding corrected ` +
        `for tickers with a split in the last 200 days (${recentSplitTickers.join(", ")})`,
    );
  }

  // ── Size bucket reassignment (was refresh-prices.ts step 4) ───────────────
  // Mutates secMap in place so today's peer-pool grouping uses the fresh bucket,
  // not yesterday's — this used to be guaranteed by running refresh-prices.ts as a
  // separate, earlier script; now it has to happen inline before grouping below.
  let bucketChanges = 0;
  for (const ticker of activeTickers) {
    if (failedTickers.has(ticker)) continue;
    const sec = secMap.get(ticker)!;
    if (sec.sharesOutstanding == null || sec.sharesOutstanding <= 0) continue;
    const price = latestPointMap.get(ticker)!.close;
    const marketCap = price * sec.sharesOutstanding;
    const newBucket = sizeBucketFromMarketCap(marketCap);
    if (newBucket !== sec.sizeBucket) {
      await db.update(securities).set({ sizeBucket: newBucket }).where(eq(securities.ticker, ticker));
      sec.sizeBucket = newBucket;
      bucketChanges++;
    }
  }
  console.log(`  Size bucket changes: ${bucketChanges}`);

  // ── Momentum as-of guard ─────────────────────────────────────────────────
  // Yahoo sometimes returns null closes for a ticker's most recent sessions (seen right after
  // SNDK's 2026-11-20 split); dropping those nulls would silently compute momentum as of an
  // older date. Such tickers get null momentum today instead (completeness 0 → "insufficient").
  const referenceDate = referenceSessionDate([...latestPointMap.values()].map((p) => p.date));
  const staleMomentum = [...priceMap.entries()]
    .filter(([, p]) => momentumPriceSeries(p, referenceDate).length === 0)
    .map(([t, p]) => `${t}@${p[0]?.date}`);
  console.log(`  Reference session: ${referenceDate} | stale price tail (momentum nulled): ${staleMomentum.length}${staleMomentum.length ? ` (${staleMomentum.slice(0, 20).join(", ")}${staleMomentum.length > 20 ? ", ..." : ""})` : ""}`);

  // ── Step 2 & raw metrics: fundamentals in DB batches, combined with Yahoo prices ──
  const allRawMetrics = new Map<string, RawMetrics | null>();
  const missingTtmTickers: string[] = [];

  let processed = 0;
  for (const batchTickers of chunk(activeTickers, BATCH_SIZE)) {
    const { incomeMap, balanceMap, cashFlowMap } = await fetchFundamentals(batchTickers);

    for (const ticker of batchTickers) {
      if (failedTickers.has(ticker)) {
        allRawMetrics.set(ticker, null);
        continue;
      }

      const sec          = secMap.get(ticker)!;
      const incomeRows    = incomeMap.get(ticker)   ?? [];
      const balanceRows   = balanceMap.get(ticker)  ?? [];
      const cashFlowRows  = cashFlowMap.get(ticker) ?? [];
      const tickerPrices  = priceMap.get(ticker)!; // present — ticker is not in failedTickers

      const ttm = buildTtmMetrics(
        ticker,
        incomeRows,
        balanceRows,
        cashFlowRows,
        latestPointMap.get(ticker)!.close,
        sec.sharesOutstanding,
      );

      if (ttm.completeness < 1) {
        missingTtmTickers.push(ticker);
        allRawMetrics.set(ticker, null);
        continue;
      }

      allRawMetrics.set(ticker, computeRawMetrics(ttm, momentumPriceSeries(tickerPrices, referenceDate)));
    }

    processed += batchTickers.length;
    process.stdout.write(`\r  Raw metrics: ${processed}/${activeTickers.length} ...`);
  }
  process.stdout.write("\n");
  console.log(`  Missing TTM data: ${missingTtmTickers.length} tickers`);

  // ── Resolve peer pools and compute factor scores ───────────────────────────
  const candidates = activeTickers
    .map((t) => secMap.get(t)!)
    .filter((s) => s.gicsSector && s.sizeBucket);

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

  // poolResultsCache: keyed by `sector~usedSize`, reused when multiple size buckets
  // fall back to the same sector-all pool. scoredTickers: prevents writing a ticker
  // twice when its exact-match pool AND a sibling bucket's sector-all fallback both
  // touch it (Postgres rejects a duplicate (ticker, date, factor) in one upsert batch).
  const poolResultsCache = new Map<string, ReturnType<typeof computeAllFactors>>();
  const scoredTickers = new Set<string>();

  for (const [key, groupTickers] of groupMap) {
    const [sector, size] = key.split("~") as [string, SizeBucket];
    const { pool, usedSize } = resolvePeerPool(candidates, sector, size);

    const validPool = pool.filter((t) => allRawMetrics.get(t) != null);
    const poolKey = `${sector}~${usedSize}`;

    if (validPool.length === 0) continue;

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

  // ── Upserts: factor scores + today's price snapshot ───────────────────────
  const snapshotRows: PriceSnapshotRow[] = [...latestPointMap.entries()].map(([ticker, p]) => ({
    ticker,
    date:     TODAY,
    open:     p.open,
    high:     p.high,
    low:      p.low,
    close:    p.close,
    adjClose: p.close,
    volume:   p.volume,
  }));

  await Promise.all([upsertScores(scoreRows), upsertPriceSnapshots(snapshotRows)]);

  // ── Retention: drop snapshots older than RETENTION_DAYS ───────────────────
  // Runs only after today's upserts succeeded. Readers only use the latest snapshot, and each
  // ticker's newest row is always kept — see src/lib/db/retention.ts.
  console.log(`\nRetention (${RETENTION_DAYS} days)`);
  await pruneHistory(pgClient, TODAY, { log: (m) => console.log(`  ${m}`) });

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log(`\nScoring summary`);
  console.log(`  Tickers scored:      ${activeTickers.length - missingTtmTickers.length - failedTickers.size}`);
  console.log(`  Peer pools computed: ${poolsProcessed}`);
  console.log(`  Score rows upserted: ${scoreRows.length}`);
  console.log(`  Price snapshots:     ${snapshotRows.length}`);
  console.log(`  Missing TTM:         ${missingTtmTickers.length}`);

  const sectorCounts = new Map<string, { total: number; missing: number }>();
  for (const ticker of activeTickers) {
    const s = secMap.get(ticker)!.gicsSector ?? "(no sector)";
    const entry = sectorCounts.get(s) ?? { total: 0, missing: 0 };
    entry.total++;
    if (missingTtmTickers.includes(ticker) || failedTickers.has(ticker)) entry.missing++;
    sectorCounts.set(s, entry);
  }
  console.log("\nSector breakdown:");
  for (const [sector, c] of [...sectorCounts.entries()].sort()) {
    const pct = c.total > 0 ? ((c.missing / c.total) * 100).toFixed(0) : "0";
    console.log(
      `  ${sector.padEnd(40)} ${c.total - c.missing}/${c.total} scored  (${pct}% missing)`,
    );
  }

  const elapsedMs = Date.now() - startedAt;
  console.log(`\nRun summary`);
  console.log(`  Processed:  ${activeTickers.length}`);
  console.log(`  Succeeded:  ${activeTickers.length - failedTickers.size}`);
  console.log(`  Failed:     ${failedTickers.size}${failedTickers.size > 0 ? ` (${[...failedTickers].slice(0, 20).join(", ")}${failedTickers.size > 20 ? ", ..." : ""})` : ""}`);
  console.log(`  Elapsed:    ${formatDuration(elapsedMs)}`);
  console.log(`  Completed:  ${new Date().toISOString()}`);
}

// Release lock on every exit path, including process.exit() calls inside main()
process.on("exit", () => releaseLock(JOB_ID));

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(() => pgClient.end());
