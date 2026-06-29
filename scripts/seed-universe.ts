/**
 * seed-universe.ts — one-time bootstrap of the securities table.
 *
 * Reads three iShares ETF holdings CSVs and upserts ticker, name, GICS sector,
 * and sector code. Requires no API calls. Idempotent — safe to re-run.
 *
 * GICS sector and code come from the iShares "Sector" column. sizeBucket and
 * sharesOutstanding are populated later by refresh-prices.ts (daily). CIK is
 * populated by seed-fundamentals.ts during EDGAR ingestion.
 *
 * CSV files (download from iShares — see data/README.md):
 *   data/sp500.csv  — iShares Core S&P 500 ETF (IVV)
 *   data/sp400.csv  — iShares Core S&P Mid-Cap ETF (MDY)
 *   data/sp600.csv  — iShares Core S&P Small-Cap ETF (IJR)
 *
 * Usage:
 *   npx tsx scripts/seed-universe.ts
 */

import { existsSync } from "fs";
import { sql as rawSql } from "drizzle-orm";
import { db, sql } from "@/lib/db/client";
import { securities } from "@/lib/db/schema";
import { parseISharesHoldings, chunk } from "@/lib/ingestion/universe";

async function main() {
  console.log("seed-universe: building ticker list from iShares CSVs...");

  const sources = [
    { path: "data/sp500.csv", label: "S&P 500 (IVV)" },
    { path: "data/sp400.csv", label: "S&P 400 (MDY)" },
    { path: "data/sp600.csv", label: "S&P 600 (IJR)" },
  ];

  const seen = new Set<string>();
  const all: ReturnType<typeof parseISharesHoldings> = [];

  for (const { path, label } of sources) {
    if (!existsSync(path)) {
      console.warn(`  ${path} not found — skipping ${label} (see data/README.md)`);
      continue;
    }
    const rows = parseISharesHoldings(path);
    let added = 0;
    for (const r of rows) {
      if (!seen.has(r.ticker)) {
        seen.add(r.ticker);
        all.push(r);
        added++;
      }
    }
    console.log(`  ${added} tickers from ${path} (${label})`);
  }

  if (all.length === 0) {
    console.error(
      "  No CSV files found. Download holdings from iShares and place them in data/. See data/README.md.",
    );
    process.exit(1);
  }

  const withSector = all.filter((r) => r.gicsSector !== null).length;
  console.log(`  Total unique tickers: ${all.length}  |  ${withSector} with GICS sector`);
  console.log("  Upserting into securities...");

  for (const rows of chunk(all, 100)) {
    await db
      .insert(securities)
      .values(
        rows.map((r) => ({
          ticker:         r.ticker,
          name:           r.name,
          gicsSector:     r.gicsSector,
          gicsSectorCode: r.gicsSectorCode,
          isActive:       true,
        })),
      )
      .onConflictDoUpdate({
        target: securities.ticker,
        set: {
          name:           rawSql`EXCLUDED.name`,
          gicsSector:     rawSql`EXCLUDED.gics_sector`,
          gicsSectorCode: rawSql`EXCLUDED.gics_sector_code`,
          isActive:       true,
          // Preserve any CIK, sizeBucket, and sharesOutstanding already on record
        },
      });
  }

  console.log(`  Done. ${all.length} securities upserted.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => sql.end());
