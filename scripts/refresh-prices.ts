/**
 * refresh-prices.ts — daily price update.
 *
 * Fetches the current quote for every active ticker from Finnhub and inserts
 * today's OHLC price row. Loops per ticker (no batch endpoint on Finnhub free
 * tier). At 60 req/min for 1,507 tickers: ~25 minutes per full run.
 *
 * Steps:
 *   1. Sync securities.sharesOutstanding from incomeStatements.sharesDiluted
 *      (one SQL UPDATE — Finnhub quotes do not include share counts).
 *   2. Fetch the current quote from Finnhub for each active ticker.
 *   3. Insert today's OHLC row. Volume is not returned by the quote endpoint
 *      and is left null; it is populated by seed-prices.ts for historical bars.
 *   4. Recompute sizeBucket from sharesOutstanding × close; update when changed.
 *
 * Run after market close (4:30 PM ET or later).
 *
 * Prerequisites:
 *   FINNHUB_TOKEN in .env.local
 *   Free token at https://finnhub.io
 *
 * Usage:
 *   npx tsx scripts/refresh-prices.ts
 */

import { eq } from "drizzle-orm";
import { db, sql } from "@/lib/db/client";
import { securities, prices } from "@/lib/db/schema";
import { FinnhubClient } from "@/lib/ingestion/finnhub-client";

const token = process.env.FINNHUB_TOKEN?.trim();
if (!token) {
  throw new Error(
    "FINNHUB_TOKEN must be set in .env.local\n" +
    "Get a free token at https://finnhub.io",
  );
}

const finnhub = new FinnhubClient(token);

// ---------------------------------------------------------------------------
// Size bucket
// ---------------------------------------------------------------------------

function sizeBucket(marketCap: number): "large" | "mid" | "small" {
  if (marketCap >= 10_000_000_000) return "large";
  if (marketCap >= 2_000_000_000)  return "mid";
  return "small";
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  console.log(`refresh-prices: updating prices for ${today}`);

  // ── Step 1: Sync sharesOutstanding from EDGAR quarterly filings ──────────
  //
  // Finnhub quotes do not include share counts. We sync sharesOutstanding from
  // the most recent quarterly income statement (sharesDiluted) seeded by
  // seed-fundamentals.ts. One SQL UPDATE; fast no-op after the first run.
  await sql`
    UPDATE securities s
    SET shares_outstanding = i.shares_diluted
    FROM (
      SELECT DISTINCT ON (ticker) ticker, shares_diluted
      FROM income_statements
      WHERE period_type = 'quarterly'
        AND shares_diluted IS NOT NULL
        AND shares_diluted > 0
      ORDER BY ticker, period_end DESC
    ) i
    WHERE s.ticker = i.ticker
      AND (
        s.shares_outstanding IS NULL
        OR s.shares_outstanding != i.shares_diluted
      )
  `;
  console.log("  sharesOutstanding synced from EDGAR");

  // ── Step 2: Load active tickers ──────────────────────────────────────────
  const active = await db
    .select({
      ticker:            securities.ticker,
      sharesOutstanding: securities.sharesOutstanding,
      sizeBucket:        securities.sizeBucket,
    })
    .from(securities)
    .where(eq(securities.isActive, true));

  const tickerMeta = new Map(
    active.map((r) => [r.ticker, { shares: r.sharesOutstanding, bucket: r.sizeBucket }]),
  );
  console.log(`  ${active.length} active tickers`);

  // ── Step 3: Fetch quotes + insert price rows ──────────────────────────────
  let inserted = 0;
  let bucketChanges = 0;
  let noData = 0;
  let i = 0;

  for (const [ticker, meta] of tickerMeta) {
    i++;
    const q = await finnhub.getQuote(ticker);

    if (!q) {
      noData++;
      continue;
    }

    await db
      .insert(prices)
      .values({
        ticker,
        date:     today,
        open:     q.o   ?? null,
        high:     q.h   ?? null,
        low:      q.l   ?? null,
        close:    q.c,
        adjClose: q.c,   // daily quote; no split adjustment needed for current price
        volume:   null,  // not returned by Finnhub quote endpoint
      })
      .onConflictDoUpdate({
        target: [prices.ticker, prices.date],
        set: {
          close:    q.c,
          adjClose: q.c,
          open:     q.o ?? null,
          high:     q.h ?? null,
          low:      q.l ?? null,
        },
      });

    inserted++;

    // Recompute size bucket when market cap has shifted tiers
    if (meta.shares != null && meta.shares > 0) {
      const marketCap = meta.shares * q.c;
      const newBucket = sizeBucket(marketCap);
      if (newBucket !== meta.bucket) {
        await db
          .update(securities)
          .set({ sizeBucket: newBucket })
          .where(eq(securities.ticker, ticker));
        bucketChanges++;
      }
    }

    if (i % 100 === 0) {
      console.log(`  ${i}/${active.length} — ${inserted} inserted so far...`);
    }
  }

  console.log(
    `Done. Inserted: ${inserted} | Bucket changes: ${bucketChanges} | No data: ${noData}`,
  );
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(() => sql.end());
