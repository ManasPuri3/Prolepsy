/**
 * seed-ciks.ts — Backfill SEC CIK numbers for securities with cik IS NULL.
 *
 * Three-phase strategy:
 *
 *  Phase 1 (bulk, 1 request):
 *    www.sec.gov/files/company_tickers.json — EDGAR's master ticker→CIK list.
 *    Covers ~95% of S&P 1500 in a single request with no per-ticker rate limiting.
 *
 *  Phase 2 (per-ticker, preferred):
 *    efts.sec.gov/LATEST/search-index?q="{TICKER}"&forms=10-K
 *    Full-text search for recent 10-K filings. Extracts entity_id from hits.
 *    Validates entity name against our DB name to reject false positives.
 *
 *  Phase 3 (per-ticker, fallback):
 *    www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={TICKER}&output=atom
 *    EDGAR's own ticker→CIK resolution. Parse <cik> tag from Atom XML response.
 *
 * Rate limit: SEC asks ≤ 10 req/sec. We use 120ms delay (~8 req/sec) for
 * per-ticker phases. Phase 1 is a single request with no delay needed.
 *
 * Safety: never overwrites an existing non-null CIK (WHERE cik IS NULL guard
 * on all UPDATE statements).
 *
 * Usage:
 *   npx tsx scripts/seed-ciks.ts
 *   npx tsx scripts/seed-ciks.ts --dry-run          # resolve without writing to DB
 *   npx tsx scripts/seed-ciks.ts --ticker TSLA       # single ticker (ignores null check)
 */

import { and, eq, isNull } from "drizzle-orm";
import { db, sql } from "@/lib/db/client";
import { securities } from "@/lib/db/schema";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const DELAY_MS = 120; // ~8 req/sec; SEC asks ≤ 10
const USER_AGENT =
  process.env.EDGAR_USER_AGENT?.trim() ?? "Prolepsy research@example.com";

const COMPANY_TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const EFTS_BASE = "https://efts.sec.gov/LATEST/search-index";
const BROWSE_BASE = "https://www.sec.gov/cgi-bin/browse-edgar";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes("--dry-run");
const SINGLE_TICKER = argv.includes("--ticker")
  ? argv[argv.indexOf("--ticker") + 1]?.toUpperCase() ?? null
  : null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Zero-pad a CIK to the standard 10-digit format. */
function padCik(raw: string | number): string {
  return String(raw).replace(/\D/g, "").padStart(10, "0");
}

/**
 * Fuzzy name match: check whether two company names refer to the same entity.
 * Strips common suffixes (Inc, Corp, Ltd, etc.) and checks for meaningful
 * word overlap. Used to validate EFTS hits against our DB company name.
 */
function nameMatches(edgarName: string, dbName: string): boolean {
  if (!edgarName || !dbName) return false;

  const normalize = (s: string) =>
    s
      .toLowerCase()
      .replace(/[,.']/g, "")
      .replace(
        /\b(inc|corp|co|ltd|llc|plc|group|holdings?|company|class [a-z]|the)\b/g,
        "",
      )
      .replace(/\s+/g, " ")
      .trim();

  const a = normalize(edgarName);
  const b = normalize(dbName);

  if (a === b) return true;
  if (a.startsWith(b.split(" ")[0] ?? "__") || b.startsWith(a.split(" ")[0] ?? "__"))
    return true;

  const aWords = new Set(a.split(" ").filter((w) => w.length > 2));
  const bWords = b.split(" ").filter((w) => w.length > 2);
  if (bWords.length === 0) return false;
  const overlap = bWords.filter((w) => aWords.has(w));
  return overlap.length / bWords.length >= 0.5;
}

// ---------------------------------------------------------------------------
// Phase 1 — bulk company_tickers.json
// ---------------------------------------------------------------------------

async function loadCompanyTickersMap(): Promise<Map<string, string>> {
  console.log("  Phase 1: fetching company_tickers.json...");
  const res = await fetch(COMPANY_TICKERS_URL, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!res.ok) throw new Error(`company_tickers.json HTTP ${res.status}`);

  // Shape: { "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." }, ... }
  const data = (await res.json()) as Record<
    string,
    { cik_str: number; ticker: string; title: string }
  >;

  const map = new Map<string, string>();
  for (const entry of Object.values(data)) {
    if (entry.ticker) {
      map.set(entry.ticker.toUpperCase(), padCik(entry.cik_str));
    }
  }
  return map;
}

/**
 * Try the raw ticker, then common EDGAR formatting variants:
 *  - dot → hyphen:  BRK.B → BRK-B
 *  - class-share hyphen insertion before last letter:
 *      BRKB → BRK-B, BFB → BF-B, MOGA → MOG-A
 *    iShares CSVs concatenate class-share suffixes; EDGAR uses a hyphen.
 */
function lookupInMap(ticker: string, map: Map<string, string>): string | null {
  // Exact match
  const direct = map.get(ticker);
  if (direct) return direct;

  // Dot → hyphen (e.g. BRK.B → BRK-B)
  const dotHyphen = map.get(ticker.replace(".", "-"));
  if (dotHyphen) return dotHyphen;

  // Class-share hyphen insertion: insert "-" before last alpha char
  // Only attempt for tickers that are all-alpha and 3–5 chars (BFB, BRKB, MOGA…)
  if (/^[A-Z]{3,5}$/.test(ticker)) {
    const hyphenated = ticker.slice(0, -1) + "-" + ticker.slice(-1);
    const classCik = map.get(hyphenated);
    if (classCik) return classCik;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Phase 2 — EFTS full-text search
// ---------------------------------------------------------------------------

type EftsSource = {
  entity_id?: string; // 10-digit padded CIK (most EDGAR API versions)
  cik?: string;       // alternative field name in some versions
  entity_name?: string;
};
type EftsResponse = {
  hits?: {
    total?: { value: number };
    hits?: Array<{ _source: EftsSource }>;
  };
};

async function resolveViaEfts(
  ticker: string,
  dbName: string,
): Promise<{ cik: string | null; ambiguous: boolean }> {
  await sleep(DELAY_MS);

  // Quoted search ensures "F" finds Ford's 10-K, not any filing mentioning "f".
  // Limiting to recent 10-Ks avoids defunct companies surfacing first.
  const q = encodeURIComponent(`"${ticker}"`);
  const url =
    `${EFTS_BASE}?q=${q}&forms=10-K&dateRange=custom&startdt=2021-01-01`;

  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!res.ok) return { cik: null, ambiguous: false };

  const data = (await res.json()) as EftsResponse;
  const hits = data.hits?.hits ?? [];
  if (hits.length === 0) return { cik: null, ambiguous: false };

  // Extract entity_id from top hits (try both field names)
  const ids = hits.slice(0, 5).map((h) => {
    const raw = h._source.entity_id ?? h._source.cik ?? "";
    return raw ? padCik(raw) : "";
  }).filter(Boolean);

  if (ids.length === 0) return { cik: null, ambiguous: false };

  const firstId = ids[0];
  const firstName = hits[0]._source.entity_name ?? "";

  // If the top hits disagree on entity, flag as ambiguous rather than guessing
  const unique = new Set(ids);
  if (unique.size > 1 && ids.slice(0, 3).some((id) => id !== firstId)) {
    return { cik: null, ambiguous: true };
  }

  // Validate the entity name against our DB to reject false positives
  if (!nameMatches(firstName, dbName)) {
    return { cik: null, ambiguous: false };
  }

  return { cik: firstId, ambiguous: false };
}

// ---------------------------------------------------------------------------
// Phase 3 — browse-edgar Atom XML fallback
// ---------------------------------------------------------------------------

async function resolveViaBrowseEdgar(ticker: string): Promise<string | null> {
  await sleep(DELAY_MS);

  // EDGAR resolves the ticker to a CIK internally and returns the company page.
  const url =
    `${BROWSE_BASE}?action=getcompany&CIK=${encodeURIComponent(ticker)}&type=10-K&dateb=&owner=include&count=1&output=atom`;

  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/atom+xml" },
  });
  if (!res.ok) return null;

  const text = await res.text();

  // Primary: <cik>0000320193</cik> element in the Atom XML
  const cikTag = text.match(/<cik>(\d+)<\/cik>/i);
  if (cikTag) return padCik(cikTag[1]);

  // Fallback: CIK appears in URLs within the page (e.g. href="...CIK=0000320193")
  const urlMatch = text.match(/CIK=0*(\d{5,10})/i);
  if (urlMatch) return padCik(urlMatch[1]);

  return null;
}

// ---------------------------------------------------------------------------
// DB write helper
// ---------------------------------------------------------------------------

async function writeCiks(resolved: Map<string, string>, total: number) {
  if (DRY_RUN) {
    console.log(`  [dry-run] Would write ${resolved.size} CIKs to securities.`);
    return;
  }

  let written = 0;
  for (const [ticker, cik] of resolved) {
    await db
      .update(securities)
      .set({ cik })
      .where(and(eq(securities.ticker, ticker), isNull(securities.cik)));
    written++;
    if (written % 100 === 0) console.log(`  DB: ${written}/${total} written...`);
  }
  console.log(`  DB: ${written} CIKs written.`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`seed-ciks: resolving CIKs from EDGAR${DRY_RUN ? " [dry-run]" : ""}...`);

  // Load target tickers
  let targets: { ticker: string; name: string }[];

  if (SINGLE_TICKER) {
    targets = await db
      .select({ ticker: securities.ticker, name: securities.name })
      .from(securities)
      .where(eq(securities.ticker, SINGLE_TICKER));
    if (targets.length === 0) {
      console.error(`  Ticker ${SINGLE_TICKER} not found in securities.`);
      return;
    }
    console.log(`  Targeting single ticker: ${SINGLE_TICKER}`);
  } else {
    targets = await db
      .select({ ticker: securities.ticker, name: securities.name })
      .from(securities)
      .where(isNull(securities.cik));
    console.log(`  ${targets.length} tickers with cik IS NULL.`);
  }

  if (targets.length === 0) {
    console.log("  Nothing to do.");
    return;
  }

  const resolved = new Map<string, string>(); // ticker → padded CIK
  const failed: string[] = [];
  const ambiguous: { ticker: string }[] = [];
  let phase1Count = 0, phase2Count = 0, phase3Count = 0;

  // ------------------------------------------------------------------
  // Phase 1: bulk lookup from company_tickers.json
  // ------------------------------------------------------------------

  const tickerMap = await loadCompanyTickersMap();
  console.log(`  Loaded ${tickerMap.size} EDGAR ticker mappings.`);

  const needsPerTicker: { ticker: string; name: string }[] = [];

  for (const row of targets) {
    const cik = lookupInMap(row.ticker, tickerMap);
    if (cik) {
      resolved.set(row.ticker, cik);
      phase1Count++;
    } else {
      needsPerTicker.push(row);
    }
  }

  console.log(
    `  Phase 1: ${phase1Count} resolved. ${needsPerTicker.length} need per-ticker lookup.`,
  );

  // ------------------------------------------------------------------
  // Phase 2: EFTS full-text search
  // ------------------------------------------------------------------

  const needsPhase3: { ticker: string; name: string }[] = [];

  if (needsPerTicker.length > 0) {
    console.log(`  Phase 2: EFTS search for ${needsPerTicker.length} tickers...`);

    for (let i = 0; i < needsPerTicker.length; i++) {
      const { ticker, name } = needsPerTicker[i];

      if ((i + 1) % 50 === 0) {
        console.log(`    ${i + 1}/${needsPerTicker.length} — ${phase2Count} resolved so far`);
      }

      const { cik, ambiguous: isAmbiguous } = await resolveViaEfts(ticker, name);

      if (cik) {
        resolved.set(ticker, cik);
        phase2Count++;
      } else if (isAmbiguous) {
        ambiguous.push({ ticker });
        needsPhase3.push({ ticker, name }); // still try Phase 3
      } else {
        needsPhase3.push({ ticker, name });
      }
    }

    console.log(
      `  Phase 2: ${phase2Count} resolved. ${needsPhase3.length} need phase 3.`,
    );
  }

  // ------------------------------------------------------------------
  // Phase 3: browse-edgar Atom XML fallback
  // ------------------------------------------------------------------

  if (needsPhase3.length > 0) {
    console.log(`  Phase 3: browse-edgar fallback for ${needsPhase3.length} tickers...`);

    for (let i = 0; i < needsPhase3.length; i++) {
      const { ticker } = needsPhase3[i];

      if ((i + 1) % 20 === 0) {
        console.log(`    ${i + 1}/${needsPhase3.length} — ${phase3Count} resolved so far`);
      }

      const cik = await resolveViaBrowseEdgar(ticker);

      if (cik) {
        resolved.set(ticker, cik);
        // Remove from ambiguous list if Phase 3 resolved it
        const idx = ambiguous.findIndex((a) => a.ticker === ticker);
        if (idx !== -1) ambiguous.splice(idx, 1);
        phase3Count++;
      } else {
        if (!ambiguous.some((a) => a.ticker === ticker)) {
          failed.push(ticker);
        }
      }
    }

    console.log(
      `  Phase 3: ${phase3Count} resolved. ${failed.length} failed. ${ambiguous.length} ambiguous.`,
    );
  }

  // ------------------------------------------------------------------
  // Write to DB
  // ------------------------------------------------------------------

  if (resolved.size > 0) {
    await writeCiks(resolved, resolved.size);
  }

  // ------------------------------------------------------------------
  // Summary
  // ------------------------------------------------------------------

  const total = targets.length;
  const resolvedCount = resolved.size;
  const pct = ((resolvedCount / total) * 100).toFixed(1);

  console.log("");
  console.log("=== seed-ciks summary ===");
  console.log(`  Tickers processed       : ${total}`);
  console.log(`  CIKs resolved           : ${resolvedCount} (${pct}%)`);
  console.log(`    Phase 1 (bulk JSON)   : ${phase1Count}`);
  console.log(`    Phase 2 (EFTS search) : ${phase2Count}`);
  console.log(`    Phase 3 (browse-edgar): ${phase3Count}`);
  console.log(`  Failed / unresolved     : ${failed.length}`);
  console.log(`  Ambiguous (review)      : ${ambiguous.length}`);

  if (failed.length > 0) {
    console.log(`\nFailed tickers (${failed.length}):`);
    // Print in rows of 10
    for (let i = 0; i < failed.length; i += 10) {
      console.log(`  ${failed.slice(i, i + 10).join(", ")}`);
    }
  }

  if (ambiguous.length > 0) {
    console.log(`\nAmbiguous — EFTS returned mixed entity IDs (${ambiguous.length}):`);
    console.log(`  ${ambiguous.map((a) => a.ticker).join(", ")}`);
    console.log("  Re-run with --ticker <SYMBOL> and --dry-run to inspect manually.");
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => sql.end());
