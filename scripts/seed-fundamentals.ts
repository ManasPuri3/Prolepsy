/**
 * seed-fundamentals.ts — EDGAR XBRL fundamentals ingestion.
 *
 * Fetches quarterly financial statement data from SEC EDGAR for all active
 * securities that have a CIK. No daily API limit. Full seed of ~1,500 tickers
 * takes ~45 minutes at the configured rate (6 req/sec).
 *
 * Designed to run at any time, independent of other scripts. Tickers without
 * a CIK are silently skipped — coverage improves as seed-universe --phase=2
 * enriches more tickers in the background. Re-run to pick up new CIKs.
 *
 * Idempotency:
 *   - Upserts via onConflictDoUpdate — safe to re-run.
 *   - Skips tickers whose income_statements.fetched_at is within --refresh-days
 *     (default 30). Override with --force to re-fetch everything.
 *   - Lock file at data/.locks/edgar.lock prevents concurrent runs.
 *   - Lock auto-expires after 4 hours in case of unclean shutdown.
 *
 * sizeBucket stability:
 *   factor_scores stores peer_sector/peer_size at computation time.
 *   Fundamentals ingestion does NOT touch factor_scores — snapshots are stable.
 *
 * Usage:
 *   npx tsx scripts/seed-fundamentals.ts
 *   npx tsx scripts/seed-fundamentals.ts --ticker AAPL        # single ticker
 *   npx tsx scripts/seed-fundamentals.ts --force               # ignore freshness
 *   npx tsx scripts/seed-fundamentals.ts --refresh-days 7      # re-fetch if > 7d old
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { gunzipSync, gzipSync } from "zlib";
import { and, eq, gt, isNotNull } from "drizzle-orm";
import { db, sql } from "@/lib/db/client";
import { securities, incomeStatements } from "@/lib/db/schema";
import {
  acquireEdgarLock as acquireLock,
  releaseEdgarLock as releaseLock,
  buildFundamentalRows,
  hasNoRows,
  previewTicker,
  writeFundamentalRows,
  type Preview,
} from "@/lib/ingestion/fundamentals-import";
import {
  fetchCompanyFacts,
  resolveMetricFull,
  type CompanyFacts,
} from "@/lib/ingestion/edgar-client";

// Metrics to audit in single-ticker mode — label → edgar-client key
const AUDIT_METRICS: [label: string, key: string][] = [
  ["revenue",              "revenue"],
  ["net_income",           "netIncome"],
  ["operating_cash_flow",  "operatingCashFlow"],
];

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const singleTicker = args.find((a) => a.startsWith("--ticker="))?.split("=")[1]?.toUpperCase();
const force = args.includes("--force");
const refreshDays = parseInt(
  args.find((a) => a.startsWith("--refresh-days="))?.split("=")[1] ?? "30",
);
// --dry-run: fetch EDGAR + build rows exactly as a real run would, then diff against the DB
// and preview the resulting TTM metrics — never upserts (and the session is set read-only).
const dryRun = args.includes("--dry-run");
const dryRunOut = args.find((a) => a.startsWith("--dry-run-out="))?.split("=")[1];
// --facts-cache=<dir>: save each downloaded companyfacts JSON (gzip) and reuse it when present,
// so a real import can apply exactly the data a preceding --dry-run previewed.
const factsCacheDir = args.find((a) => a.startsWith("--facts-cache="))?.slice("--facts-cache=".length);

async function loadCompanyFacts(cik: string): Promise<CompanyFacts | null> {
  if (!factsCacheDir) return fetchCompanyFacts(cik);
  const file = `${factsCacheDir}/CIK${cik.replace(/\D/g, "").padStart(10, "0")}.json.gz`;
  if (existsSync(file)) return JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as CompanyFacts;
  const facts = await fetchCompanyFacts(cik);
  if (facts) { mkdirSync(factsCacheDir, { recursive: true }); writeFileSync(file, gzipSync(JSON.stringify(facts))); }
  return facts;
}


// ---------------------------------------------------------------------------
// Freshness check — which tickers were ingested recently?
// ---------------------------------------------------------------------------

async function getRecentlyFetchedTickers(days: number): Promise<Set<string>> {
  if (force) return new Set();

  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const rows = await db
    .selectDistinct({ ticker: incomeStatements.ticker })
    .from(incomeStatements)
    .where(gt(incomeStatements.fetchedAt, new Date(cutoff)));

  return new Set(rows.map((r) => r.ticker));
}

// Statement builders, upserts and the dry-run preview live in
// src/lib/ingestion/fundamentals-import.ts (shared with refresh-fundamentals.ts).

const previews: Preview[] = [];

// ---------------------------------------------------------------------------
// Per-ticker ingestion
// ---------------------------------------------------------------------------

async function ingestTicker(
  ticker: string,
  cik: string,
): Promise<"ok" | "no-data" | "error"> {
  let facts: CompanyFacts | null = null;
  try {
    facts = await loadCompanyFacts(cik);
  } catch (err) {
    console.error(`  [error] ${ticker}: ${(err as Error).message}`);
    return "error";
  }

  if (!facts) {
    console.warn(`  [skip] ${ticker}: no EDGAR data (CIK ${cik})`);
    return "no-data";
  }

  // Concept audit — printed in single-ticker mode before any DB writes
  if (singleTicker) {
    console.log(`\n${ticker} concept resolution:`);
    for (const [label, key] of AUDIT_METRICS) {
      const { concept } = resolveMetricFull(facts, key);
      console.log(`  ${label.padEnd(22)} → ${concept ?? "(no match)"}`);
    }
    console.log("");
  }

  const fetchedAt = new Date();

  const rows = buildFundamentalRows(ticker, facts, fetchedAt);

  if (hasNoRows(rows)) {
    console.warn(`  [skip] ${ticker}: EDGAR returned no quarterly facts`);
    return "no-data";
  }

  if (dryRun) {
    try {
      previews.push(await previewTicker(ticker, rows.incomeRows, rows.balanceRows, rows.cashFlowRows, rows.preserveShares));
    } catch (err) {
      console.error(`  [preview-error] ${ticker}: ${(err as Error).message?.slice(0, 120)}`);
      return "error";
    }
    return "ok";
  }

  try {
    await writeFundamentalRows(rows);
  } catch (err) {
    console.error(`  [db-error] ${ticker}: ${(err as Error).message?.slice(0, 120)}`);
    return "error";
  }

  return "ok";
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log("seed-fundamentals: EDGAR quarterly ingestion");
  if (force) console.log("  --force: re-fetching all tickers regardless of freshness");
  if (singleTicker) console.log(`  --ticker: processing only ${singleTicker}`);

  if (dryRun) {
    console.log("  --dry-run: no writes; session set read-only");
    await sql`SET default_transaction_read_only = on`;
  }

  if (!acquireLock()) process.exit(1);

  // Register cleanup — ensures lock is always released
  process.on("SIGINT", () => { releaseLock(); process.exit(130); });
  process.on("SIGTERM", () => { releaseLock(); process.exit(143); });

  try {
    // Load candidates: active securities with a known CIK
    const candidates = await db
      .select({ ticker: securities.ticker, cik: securities.cik })
      .from(securities)
      .where(
        and(
          eq(securities.isActive, true),
          isNotNull(securities.cik),
          singleTicker ? eq(securities.ticker, singleTicker) : undefined,
        ),
      );

    if (candidates.length === 0) {
      console.log(
        singleTicker
          ? `  ${singleTicker} not found or has no CIK (populated after first EDGAR ingestion with a known CIK).`
          : "  No active securities with CIK found. Run seed-universe first, then re-run after CIKs are available.",
      );
      return;
    }

    // Determine which tickers were already fetched recently
    const recentlyFetched = await getRecentlyFetchedTickers(refreshDays);

    const pending = candidates.filter(
      ({ ticker }) => !recentlyFetched.has(ticker),
    );

    const skippedCount = candidates.length - pending.length;
    console.log(
      `  ${candidates.length} active securities with CIK` +
        `  |  ${skippedCount} recently fetched (skipping)` +
        `  |  ${pending.length} to process`,
    );

    if (pending.length === 0) {
      console.log(
        `  All tickers fetched within the last ${refreshDays} days. Use --force to override.`,
      );
      return;
    }

    // Ingest
    let ok = 0;
    let noData = 0;
    let errors = 0;

    for (let i = 0; i < pending.length; i++) {
      const { ticker, cik } = pending[i];
      const result = await ingestTicker(ticker, cik!);

      if (result === "ok") ok++;
      else if (result === "no-data") noData++;
      else errors++;

      if ((i + 1) % 50 === 0 || i === pending.length - 1) {
        console.log(
          `  ${i + 1}/${pending.length} processed` +
            `  |  ok: ${ok}  no-data: ${noData}  errors: ${errors}`,
        );
      }
    }

    console.log(
      `\nDone. ok: ${ok} | no-data: ${noData} | errors: ${errors}` +
        `${errors > 0 ? " — re-run to retry errors" : ""}`,
    );
    if (dryRun) {
      if (dryRunOut) writeFileSync(dryRunOut, JSON.stringify(previews, null, 1));
      const changedTickers = previews.filter((p) => p.newRows.income + p.newRows.balance + p.newRows.cashFlow + p.changedRows.income + p.changedRows.balance + p.changedRows.cashFlow > 0);
      console.log(`Dry run: ${changedTickers.length}/${previews.length} tickers would change${dryRunOut ? ` — details in ${dryRunOut}` : ""}. Nothing was written.`);
    }
  } finally {
    releaseLock();
    // Don't leave the read-only flag on a pooled server connection for the next client.
    if (dryRun) await sql`RESET default_transaction_read_only`.catch(() => {});
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => sql.end());