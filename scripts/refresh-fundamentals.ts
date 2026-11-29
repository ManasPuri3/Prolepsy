/**
 * refresh-fundamentals.ts — weekly incremental EDGAR fundamentals refresh.
 *
 * Scans EDGAR's daily filing indexes since the last run, records 10-K/10-Q filings
 * (incl. amendments) from universe companies as pending, and re-runs the existing
 * importer (src/lib/ingestion/fundamentals-import.ts) for each company once its filing
 * shows up in Company Facts. State lives in fundamentals_refresh_state /
 * fundamentals_filings, so a skipped week, a Company Facts delay or a failed run is
 * picked up by the next one. Scores are not recomputed here — the daily
 * compute-scores run reads the refreshed rows.
 *
 * Usage:
 *   npx tsx scripts/refresh-fundamentals.ts                 # real run
 *   npx tsx scripts/refresh-fundamentals.ts --dry-run       # read-only: scan + check + preview, no writes
 *   npx tsx scripts/refresh-fundamentals.ts --since=2026-11-21   # rescan indexes from this date
 *   npx tsx scripts/refresh-fundamentals.ts --retry-failed  # requeue filings that hit the attempt limit
 *   --dry-run-out=<file>  write the per-ticker preview JSON (dry run only)
 *
 * Requires DATABASE_URL and EDGAR_USER_AGENT ("AppName contact@example.com").
 */

import { appendFileSync, writeFileSync } from "fs";
import { and, eq, isNotNull, sql as rawSql } from "drizzle-orm";
import { db, sql } from "@/lib/db/client";
import { incomeStatements, securities } from "@/lib/db/schema";
import {
  acquireEdgarLock,
  releaseEdgarLock,
  buildFundamentalRows,
  hasNoRows,
  previewTicker,
  writeFundamentalRows,
  type Preview,
} from "@/lib/ingestion/fundamentals-import";
import { fetchCompanyFactsStrict, fetchDailyIndexListing, fetchMasterIndex } from "@/lib/ingestion/edgar-client";
import { addDays, masterIndexDates, normalizeCik } from "@/lib/ingestion/edgar-index";
import {
  DryRunStore,
  formatReport,
  reportHasErrors,
  runIncrementalRefresh,
  type TickerImporter,
} from "@/lib/ingestion/incremental-refresh";
import { PgRefreshStore } from "@/lib/ingestion/refresh-store-pg";

const args = process.argv.slice(2);
const arg = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const dryRun = args.includes("--dry-run");
const retryFailed = args.includes("--retry-failed");
const since = arg("since")?.trim() || undefined;
const dryRunOut = arg("dry-run-out");

// First-ever run: start a week before the newest stored import, so filings that were
// already filed but not yet in Company Facts at that import are still picked up.
const BOOTSTRAP_OVERLAP_DAYS = 7;

async function main(): Promise<number> {
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error(`--since must be YYYY-MM-DD, got "${since}"`);
  if (!process.env.EDGAR_USER_AGENT?.trim()) {
    throw new Error('EDGAR_USER_AGENT is not set (SEC requires "AppName contact@example.com")');
  }

  console.log(`refresh-fundamentals: weekly incremental EDGAR refresh${dryRun ? " — DRY RUN (read-only, nothing is written)" : ""}`);
  if (dryRun) await sql`SET default_transaction_read_only = on`;
  if (!acquireEdgarLock()) return 1;

  try {
    const active = await db
      .select({ ticker: securities.ticker, cik: securities.cik })
      .from(securities)
      .where(and(eq(securities.isActive, true), isNotNull(securities.cik)));
    const universe = new Map<string, string[]>();
    for (const { ticker, cik } of active) {
      const k = normalizeCik(cik!);
      universe.set(k, [...(universe.get(k) ?? []), ticker].sort());
    }
    console.log(`  Universe: ${active.length} active tickers with a CIK (${universe.size} companies)`);

    const base = new PgRefreshStore(sql);
    let store;
    try {
      store = dryRun ? await DryRunStore.wrap(base) : base;
      if (!dryRun) await base.getCursor();
    } catch (e) {
      if (!/fundamentals_(refresh_state|filings)/.test(String((e as Error).message))) throw e;
      if (!dryRun) throw new Error("refresh state tables are missing — apply migrations/0003_weekly_fundamentals_refresh.sql first");
      console.log("  Refresh state tables not created yet — dry run starts from empty state");
      store = DryRunStore.empty();
    }

    const previews: Preview[] = [];
    const importer: TickerImporter = {
      async importTicker(ticker, facts) {
        const rows = buildFundamentalRows(ticker, facts, new Date());
        if (hasNoRows(rows)) return "no-data";
        if (dryRun) {
          previews.push(await previewTicker(ticker, rows.incomeRows, rows.balanceRows, rows.cashFlowRows, rows.preserveShares));
        } else {
          await writeFundamentalRows(rows);
        }
        return "ok";
      },
    };

    const report = await runIncrementalRefresh(
      {
        store,
        importer,
        edgar: {
          listIndexDates: async (y, q) => {
            const names = await fetchDailyIndexListing(y, q);
            return names ? masterIndexDates(names) : null;
          },
          fetchIndex: fetchMasterIndex,
          fetchCompanyFacts: fetchCompanyFactsStrict,
        },
      },
      {
        today: new Date().toISOString().slice(0, 10),
        universe,
        since,
        retryFailed,
        bootstrapSince: async () => {
          const [r] = await db.select({ d: rawSql<string | null>`max(${incomeStatements.fetchedAt})::date::text` }).from(incomeStatements);
          if (!r?.d) throw new Error("no stored fundamentals to bootstrap from — pass --since=YYYY-MM-DD");
          const start = addDays(r.d, -BOOTSTRAP_OVERLAP_DAYS);
          console.log(`  First run: no stored cursor — starting ${BOOTSTRAP_OVERLAP_DAYS} days before the newest import (${r.d}) → ${start}`);
          return start;
        },
        log: (l) => console.log(`  ${l}`),
      },
    );

    const lines = formatReport(report);
    if (dryRun) {
      lines.push(`Dry-run previews: ${previews.length} ticker imports`);
      for (const p of previews) {
        const n = p.newRows, c = p.changedRows;
        lines.push(
          `  ${p.ticker}: +${n.income}/${n.balance}/${n.cashFlow} new, ${c.income}/${c.balance}/${c.cashFlow} changed (income/balance/cash flow)` +
            ` | latest quarter ${p.before.latestIncomePeriod ?? "-"} → ${p.after.latestIncomePeriod ?? "-"}`,
        );
      }
      if (dryRunOut) writeFileSync(dryRunOut, JSON.stringify(previews, null, 1));
      lines.push("DRY RUN: nothing was written — cursor, filing status and fundamentals are unchanged.");
    }
    console.log("\n" + lines.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Fundamentals refresh${dryRun ? " (dry run)" : ""}\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
    }
    return reportHasErrors(report) ? 1 : 0;
  } finally {
    releaseEdgarLock();
    if (dryRun) await sql`RESET default_transaction_read_only`.catch(() => {});
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    console.error(String((err as Error)?.message ?? err).replace(/postgres(ql)?:\/\/\S+/g, "<redacted>"));
    process.exitCode = 1;
  })
  .finally(() => sql.end());
