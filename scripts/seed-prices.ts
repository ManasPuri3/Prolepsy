/**
 * seed-prices.ts — historical price backfill using Tiingo EOD API.
 *
 * Fetches 2 years of split- and dividend-adjusted daily OHLCV for all active
 * tickers that do not yet have a complete historical range in the database.
 *
 * Rate limits (Tiingo free tier):
 *   50 requests / hour
 *   1,000 requests / day
 *
 * When the hourly budget is exhausted the script prints a summary and exits
 * cleanly (code 0). Schedule it hourly via Windows Task Scheduler; it resumes
 * automatically from where it left off — no manual bookkeeping required.
 *
 * Rate state is persisted in .tiingo-state.json at the project root.
 * That file is already listed in .gitignore.
 *
 * Prerequisites:
 *   TIINGO_TOKEN in .env.local (free at https://api.tiingo.com)
 *
 * Usage:
 *   npx tsx scripts/seed-prices.ts               # seed all tickers needing history
 *   npx tsx scripts/seed-prices.ts --resume       # same — explicit continuation intent
 *   npx tsx scripts/seed-prices.ts --from=2023-01-01
 *   npx tsx scripts/seed-prices.ts --tickers=AAPL,JPM,XOM  (skip rate guard)
 *
 * Windows Task Scheduler — run every hour until universe is fully seeded:
 *
 *   Option A (direct command — substitute your project path):
 *     schtasks /create /tn "Prolepsy-SeedPrices" ^
 *       /tr "cmd /c \"cd /d C:\path\to\Prolepsy && npx tsx scripts/seed-prices.ts --resume\"" ^
 *       /sc HOURLY /f
 *
 *   Option B (batch file — more reliable for long paths):
 *     1. Save scripts/seed-prices.bat:
 *          @echo off
 *          cd /d "C:\path\to\Prolepsy"
 *          npx tsx scripts/seed-prices.ts --resume
 *     2. schtasks /create /tn "Prolepsy-SeedPrices" ^
 *          /tr "\"C:\path\to\Prolepsy\scripts\seed-prices.bat\"" ^
 *          /sc HOURLY /f
 *
 *   To remove the task when seeding is complete:
 *     schtasks /delete /tn "Prolepsy-SeedPrices" /f
 */

import { readFileSync, writeFileSync } from "fs";
import { eq, min } from "drizzle-orm";
import { db, sql } from "@/lib/db/client";
import { securities, prices } from "@/lib/db/schema";
import { TiingoClient } from "@/lib/ingestion/tiingo-client";

// ---------------------------------------------------------------------------
// Rate-limit configuration
// ---------------------------------------------------------------------------

const HOURLY_LIMIT = 50;
const DAILY_LIMIT  = 1_000;
const STATE_FILE   = ".tiingo-state.json";

type RateState = {
  date:       string;  // "YYYY-MM-DD" — resets dailyCount when the calendar day changes
  dailyCount: number;
  hourSlot:   string;  // "YYYY-MM-DDTHH" — resets hourCount when the hour changes
  hourCount:  number;
};

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function currentHourSlot(): string {
  return new Date().toISOString().slice(0, 13);
}

function loadState(): RateState {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8")) as RateState;
    const today  = todayStr();
    const slot   = currentHourSlot();
    if (parsed.date !== today) {
      return { date: today, dailyCount: 0, hourSlot: slot, hourCount: 0 };
    }
    if (parsed.hourSlot !== slot) {
      return { ...parsed, hourSlot: slot, hourCount: 0 };
    }
    return parsed;
  } catch {
    return { date: todayStr(), dailyCount: 0, hourSlot: currentHourSlot(), hourCount: 0 };
  }
}

function saveState(state: RateState): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);

const fromDate = args.find((a) => a.startsWith("--from="))?.slice(7)
  ?? new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const tickerOverride = args.find((a) => a.startsWith("--tickers="))?.slice(10);
const isResume       = args.includes("--resume");

const token = process.env.TIINGO_TOKEN?.trim();
if (!token) {
  throw new Error(
    "TIINGO_TOKEN must be set in .env.local\n" +
    "Free token at https://api.tiingo.com (instant sign-up, no credit card)\n" +
    `Free tier: ${HOURLY_LIMIT} req/hour, ${DAILY_LIMIT} req/day`,
  );
}

const tiingo = new TiingoClient(token);

// ---------------------------------------------------------------------------
// Full-history check
// ---------------------------------------------------------------------------

// A ticker is considered fully seeded when its earliest price row falls within
// GRACE_DAYS of fromDate. This handles non-trading weekends, holidays, and
// tickers listed slightly after fromDate without flagging them for re-fetch.
const GRACE_DAYS = 14;

function isFullySeeded(earliestDate: string | null | undefined): boolean {
  if (!earliestDate) return false;
  const graceCutoff = new Date(new Date(fromDate).getTime() + GRACE_DAYS * 86_400_000)
    .toISOString().slice(0, 10);
  return earliestDate <= graceCutoff;
}

// ---------------------------------------------------------------------------
// Summary printer
// ---------------------------------------------------------------------------

function printSummary(opts: {
  processedThisRun: number;
  barsInserted:     number;
  alreadySeeded:    number;
  noData:           number;
  remaining:        number;
  state:            RateState;
}) {
  console.log("\n── Summary ─────────────────────────────────────────────────");
  console.log(`  Processed this run : ${opts.processedThisRun} tickers (${opts.barsInserted.toLocaleString()} bars)`);
  console.log(`  Already seeded     : ${opts.alreadySeeded} tickers (skipped)`);
  console.log(`  No data (Tiingo)   : ${opts.noData} tickers`);
  console.log(`  Still remaining    : ${opts.remaining} tickers`);
  console.log(`  Daily budget used  : ${opts.state.dailyCount} / ${DAILY_LIMIT}`);
  console.log(`  Hourly budget used : ${opts.state.hourCount} / ${HOURLY_LIMIT}`);
  if (opts.remaining > 0) {
    console.log(`  → Re-run next hour to continue (or run manually now if daily budget allows).`);
  } else {
    console.log(`  ✓ Universe fully seeded.`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const label = isResume ? "resume" : "seed";
  console.log(`\nseed-prices [${label}]: history from ${fromDate} → ${todayStr()}`);

  const state = loadState();
  console.log(`  Budget: hourly ${state.hourCount}/${HOURLY_LIMIT}, daily ${state.dailyCount}/${DAILY_LIMIT}`);

  // Fast-exit if we're already at the limit before doing any work.
  if (state.hourCount >= HOURLY_LIMIT) {
    console.log("  Hourly budget already exhausted. Try again next hour.");
    process.exit(0);
  }
  if (state.dailyCount >= DAILY_LIMIT) {
    console.log("  Daily budget exhausted. Try again tomorrow.");
    process.exit(0);
  }

  // ── Build the work list ──────────────────────────────────────────────────

  let toSeed: string[];
  let alreadySeededCount = 0;

  if (tickerOverride) {
    // Explicit --tickers flag: bypass rate guard, seed exactly these.
    toSeed = tickerOverride.split(",").map((t) => t.trim().toUpperCase());
    console.log(`  Seeding specific tickers: ${toSeed.join(", ")}`);
  } else {
    // Load all active tickers.
    const active = await db
      .select({ ticker: securities.ticker })
      .from(securities)
      .where(eq(securities.isActive, true));

    // Batch-fetch the earliest price date per ticker (one round-trip).
    const priceStats = await db
      .select({ ticker: prices.ticker, earliest: min(prices.date) })
      .from(prices)
      .groupBy(prices.ticker);

    const earliestMap = new Map(priceStats.map((r) => [r.ticker, r.earliest ?? null]));

    toSeed = [];
    for (const { ticker } of active) {
      if (isFullySeeded(earliestMap.get(ticker))) {
        alreadySeededCount++;
      } else {
        toSeed.push(ticker);
      }
    }

    console.log(
      `  ${active.length} active tickers — ` +
      `${alreadySeededCount} fully seeded, ${toSeed.length} remaining`,
    );
  }

  if (toSeed.length === 0) {
    console.log("  Nothing to seed — universe is fully seeded.\n");
    saveState(state);
    return;
  }

  // ── Main fetch loop ──────────────────────────────────────────────────────

  let processed    = 0;
  let noData       = 0;
  let barsInserted = 0;

  for (const [idx, ticker] of toSeed.entries()) {
    // Refresh hour slot — the run might cross an hour boundary.
    const currentSlot = currentHourSlot();
    if (currentSlot !== state.hourSlot) {
      state.hourSlot  = currentSlot;
      state.hourCount = 0;
    }

    // Check limits before making the request.
    if (state.hourCount >= HOURLY_LIMIT) {
      console.log(`\n  Hourly budget reached (${HOURLY_LIMIT} req/hour).`);
      printSummary({
        processedThisRun: processed,
        barsInserted,
        alreadySeeded:    alreadySeededCount,
        noData,
        remaining:        toSeed.length - idx,
        state,
      });
      saveState(state);
      process.exit(0);
    }
    if (state.dailyCount >= DAILY_LIMIT) {
      console.log(`\n  Daily budget reached (${DAILY_LIMIT} req/day).`);
      printSummary({
        processedThisRun: processed,
        barsInserted,
        alreadySeeded:    alreadySeededCount,
        noData,
        remaining:        toSeed.length - idx,
        state,
      });
      saveState(state);
      process.exit(0);
    }

    // Count the request before issuing it — any HTTP call consumes quota.
    state.hourCount++;
    state.dailyCount++;

    const eodRows = await tiingo.getEodPrices(ticker, fromDate);

    if (!eodRows || eodRows.length === 0) {
      noData++;
      continue;
    }

    const rows = eodRows.map((row) => ({
      ticker,
      date:     row.date.slice(0, 10),
      open:     row.open      ?? null,
      high:     row.high      ?? null,
      low:      row.low       ?? null,
      close:    row.adjClose  ?? null,
      adjClose: row.adjClose  ?? null,
      volume:   row.adjVolume ? Math.round(row.adjVolume) : (row.volume ?? null),
    }));

    for (let i = 0; i < rows.length; i += 500) {
      await db.insert(prices).values(rows.slice(i, i + 500)).onConflictDoNothing();
    }

    barsInserted += rows.length;
    processed++;

    process.stdout.write(
      `\r  ${idx + 1}/${toSeed.length} — ${processed} seeded  |  ` +
      `hourly: ${state.hourCount}/${HOURLY_LIMIT}  daily: ${state.dailyCount}/${DAILY_LIMIT}  `,
    );
  }

  process.stdout.write("\n");
  saveState(state);

  printSummary({
    processedThisRun: processed,
    barsInserted,
    alreadySeeded:    alreadySeededCount,
    noData,
    remaining:        0,
    state,
  });
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(() => sql.end());
