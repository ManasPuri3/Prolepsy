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

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "fs";
import { gunzipSync, gzipSync } from "zlib";
import { and, desc, eq, gt, isNotNull, sql as rawSql } from "drizzle-orm";
import { db, sql } from "@/lib/db/client";
import { securities, prices, incomeStatements, balanceSheets, cashFlows } from "@/lib/db/schema";
import { buildTtmMetrics } from "@/lib/factors/ttm";
import { computeRawMetrics } from "@/lib/factors/raw-metrics";
import { RECENT_QUARTERS_WINDOW, sharesPreservePeriods } from "@/lib/ingestion/shares-window";
import {
  fetchCompanyFacts,
  resolveMetric,
  resolveMetricFull,
  type CompanyFacts,
  type PeriodFact,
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
// Lock file — prevents concurrent runs that would waste API quota
// ---------------------------------------------------------------------------

const LOCK_DIR = "data/.locks";
const LOCK_FILE = `${LOCK_DIR}/edgar.lock`;
const LOCK_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

type LockData = { startedAt: string; pid: number };

function acquireLock(): boolean {
  mkdirSync(LOCK_DIR, { recursive: true });

  if (existsSync(LOCK_FILE)) {
    try {
      const lock: LockData = JSON.parse(readFileSync(LOCK_FILE, "utf-8"));
      const age = Date.now() - new Date(lock.startedAt).getTime();
      if (age < LOCK_TTL_MS) {
        console.error(
          `\nLock held by PID ${lock.pid} since ${lock.startedAt}.\n` +
            `If that process is no longer running, delete ${LOCK_FILE} and retry.\n`,
        );
        return false;
      }
      console.warn(`Stale lock found (${Math.round(age / 60_000)}m old) — overwriting.`);
    } catch {
      // Corrupt lock file — overwrite it
    }
  }

  writeFileSync(
    LOCK_FILE,
    JSON.stringify({ startedAt: new Date().toISOString(), pid: process.pid }),
  );
  return true;
}

function releaseLock(): void {
  try {
    if (existsSync(LOCK_FILE)) rmSync(LOCK_FILE);
  } catch {
    // Best-effort cleanup
  }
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

// ---------------------------------------------------------------------------
// Statement builders
//
// Each takes the resolved metric maps for a ticker and builds the arrays of
// rows to upsert. Derivations (ebitda, free_cash_flow, tangible_book_value)
// happen here, not in the edgar client.
// ---------------------------------------------------------------------------

type IncomeRow = typeof incomeStatements.$inferInsert;
type BalanceRow = typeof balanceSheets.$inferInsert;
type CashFlowRow = typeof cashFlows.$inferInsert;

// EDGAR `val` can be non-integer due to YTD chain subtraction floating-point
// imprecision or older filings that use fractional units (e.g. thousands).
// Apply to every bigint monetary column before insert.
const roundBI = (v: number | null | undefined): number | null =>
  v != null ? Math.round(v) : null;

// ---------------------------------------------------------------------------
// sharesDiluted sanity validation
//
// Three magnitude/recency-based checks — general rules, not ticker-specific —
// that catch SEC filer-side XBRL scale/decimals mistagging. This is a
// *different* failure mode than the YTD-dechaining bug edgar-client.ts
// corrects for: dechaining produces erratic, wildly-alternating garbage
// between quarters, whereas a scale/decimals mistag produces values that are
// internally smooth and consistent — just off by a constant factor (observed
// in the wild: some filers report this concept in thousands or millions
// without the unit being distinguishable from a raw share count; at least one
// filer mixes scales between quarters within its own history). A missing
// value is preferable to a plausible-looking but wrong one, so every check
// here drops data rather than guesses a rescale factor.
// ---------------------------------------------------------------------------

const MIN_PLAUSIBLE_SHARES = 1_000_000; // no real S&P 1500 constituent has fewer
// Real mega-cap splits within a 4-year window are common and can be steep (AMZN and
// GOOG both did 20:1 splits in 2022) — those must clear this bar. Observed filer-side
// scale bugs are orders of magnitude larger (1,000x-1,000,000x in the cases found), so
// 100x leaves a wide, safe margin between "real corporate action" and "scale error"
// without needing to special-case any specific split.
const MAX_CROSS_QUARTER_RATIO = 100;
const MAX_STALENESS_DAYS = 450; // ~15 months — one messy/skipped quarter is normal; a longer gap between the newest EDGAR-reported period and the newest one that survives the floor means recent quarters are being systematically dropped, not just one outlier

function daysBetween(a: string, b: string): number {
  return Math.abs(new Date(b).getTime() - new Date(a).getTime()) / (1000 * 60 * 60 * 24);
}

function validateSharesDiluted(
  ticker: string,
  sharesDilutedFull: Map<string, PeriodFact>,
): Map<string, PeriodFact> {
  // Scope to the recent window before running any check — see RECENT_QUARTERS_WINDOW.
  const sharesDiluted = new Map(
    [...sharesDilutedFull.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, RECENT_QUARTERS_WINDOW),
  );

  // Check 1 — absolute floor: drop any single quarter below the plausible minimum.
  const floored = new Map(
    [...sharesDiluted.entries()].filter(([periodEnd, fact]) => {
      if (fact.value < MIN_PLAUSIBLE_SHARES) {
        console.warn(
          `  [flagged] ${ticker}: sharesDiluted ${fact.value.toLocaleString()} for ${periodEnd} ` +
            `is below the plausible floor (${MIN_PLAUSIBLE_SHARES.toLocaleString()}) — dropped.`,
        );
        return false;
      }
      return true;
    }),
  );

  // Check 2 — staleness: if the newest surviving (post-floor) quarter is much
  // older than the newest quarter EDGAR reports *any* value for (regardless of
  // validity), that means recent quarters are being systematically dropped —
  // e.g. a filer switched scale/decimals tagging partway through its history
  // and never reverted. A pre-switch survivor isn't "current" data; using it
  // as if it were is the exact "plausible-looking but wrong" failure mode this
  // validator exists to prevent, so drop the whole series instead.
  const allPeriods = [...sharesDiluted.keys()].sort();
  const survivingPeriods = [...floored.keys()].sort();
  if (allPeriods.length > 0 && survivingPeriods.length > 0) {
    const newestOverall = allPeriods[allPeriods.length - 1];
    const newestSurviving = survivingPeriods[survivingPeriods.length - 1];
    const gapDays = daysBetween(newestSurviving, newestOverall);
    if (gapDays > MAX_STALENESS_DAYS) {
      console.warn(
        `  [FLAGGED FOR REVIEW] ${ticker}: newest valid sharesDiluted quarter (${newestSurviving}) ` +
          `is ${Math.round(gapDays)} days older than the newest EDGAR-reported period (${newestOverall}) ` +
          `— recent quarters are being systematically dropped, likely an ongoing filer-side scale change. ` +
          `Nulled entire series rather than use stale data as current.`,
      );
      return new Map();
    }
  }

  // Check 3 — cross-quarter consistency: a real company's own share count
  // doesn't swing by more than MAX_CROSS_QUARTER_RATIO within its recent
  // history. A wider swing means at least one quarter is scaled differently
  // than the others, and the data alone can't tell us which quarters are the
  // "good" ones — drop the whole series for this ticker rather than trust any
  // single value, and surface it distinctly for manual review.
  const values = [...floored.values()].map((f) => f.value);
  if (values.length >= 2) {
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (min > 0 && max / min > MAX_CROSS_QUARTER_RATIO) {
      console.warn(
        `  [FLAGGED FOR REVIEW] ${ticker}: sharesDiluted inconsistent across quarters ` +
          `(min=${min.toLocaleString()}, max=${max.toLocaleString()}, ratio=${(max / min).toFixed(1)}x) ` +
          `— likely filer-side XBRL scale/decimals mistagging. Nulled entire series.`,
      );
      return new Map();
    }
  }

  if (floored.size === 0 && sharesDiluted.size > 0) {
    console.warn(
      `  [FLAGGED FOR REVIEW] ${ticker}: every recent sharesDiluted quarter was below the ` +
        `plausible floor — no usable data in the recent window.`,
    );
  }

  return floored;
}

function buildIncomeRows(
  ticker: string,
  facts: CompanyFacts,
  fetchedAt: Date,
): { rows: IncomeRow[]; preserveShares: Set<string> } {
  const revenue        = resolveMetric(facts, "revenue");
  const costOfRevenue  = resolveMetric(facts, "costOfRevenue");
  const grossProfit    = resolveMetric(facts, "grossProfit");
  const operatingIncome = resolveMetric(facts, "operatingIncome");
  const interestExpense = resolveMetric(facts, "interestExpense");
  const netIncome      = resolveMetric(facts, "netIncome");
  const epsDiluted     = resolveMetric(facts, "epsDiluted");
  const sharesDilutedAll = resolveMetric(facts, "sharesDiluted");
  const sharesDiluted  = validateSharesDiluted(ticker, sharesDilutedAll);
  // D&A for EBITDA derivation — lives in the cash flow section but we need it here
  const dna            = resolveMetric(facts, "depreciationAndAmortization");

  // Union of all period_ends across all income metrics
  const periods = new Set<string>([
    ...revenue.keys(),
    ...grossProfit.keys(),
    ...operatingIncome.keys(),
    ...netIncome.keys(),
  ]);

  const rows: IncomeRow[] = [];
  for (const periodEnd of periods) {
    // Use the richest available fact to get fiscal year / quarter metadata
    const meta =
      revenue.get(periodEnd) ??
      operatingIncome.get(periodEnd) ??
      netIncome.get(periodEnd)!;

    const opInc = operatingIncome.get(periodEnd)?.value ?? null;
    const dnaVal = dna.get(periodEnd)?.value ?? null;
    // EBITDA = operatingIncome + D&A. Null if either component is unavailable.
    const ebitda = opInc !== null && dnaVal !== null ? opInc + dnaVal : null;

    rows.push({
      ticker,
      periodEnd,
      periodType:      "quarterly",
      fiscalYear:      meta.fiscalYear,
      fiscalQuarter:   meta.fiscalQuarter,
      revenue:         roundBI(revenue.get(periodEnd)?.value),
      costOfRevenue:   roundBI(costOfRevenue.get(periodEnd)?.value),
      grossProfit:     roundBI(grossProfit.get(periodEnd)?.value),
      operatingIncome: roundBI(opInc),
      ebitda:          roundBI(ebitda),
      interestExpense: roundBI(interestExpense.get(periodEnd)?.value),
      netIncome:       roundBI(netIncome.get(periodEnd)?.value),
      epsDiluted:      epsDiluted.get(periodEnd)?.value ?? null,
      sharesDiluted:   roundBI(sharesDiluted.get(periodEnd)?.value),
      fetchedAt,
    });
  }

  return { rows, preserveShares: sharesPreservePeriods(periods, sharesDilutedAll.keys()) };
}

function buildBalanceRows(
  ticker: string,
  facts: CompanyFacts,
  fetchedAt: Date,
): BalanceRow[] {
  const totalAssets       = resolveMetric(facts, "totalAssets");
  const currentAssets     = resolveMetric(facts, "currentAssets");
  const cashAndEquiv      = resolveMetric(facts, "cashAndEquivalents");
  const totalLiabilities  = resolveMetric(facts, "totalLiabilities");
  const currentLiabilities = resolveMetric(facts, "currentLiabilities");
  const totalDebt         = resolveMetric(facts, "totalDebt");
  const longTermDebt      = resolveMetric(facts, "longTermDebt");
  const totalEquity       = resolveMetric(facts, "totalEquity");
  const goodwill          = resolveMetric(facts, "goodwill");
  const intangibles       = resolveMetric(facts, "intangibles");
  // Cover-page "as of" date rarely matches a fiscal quarter-end (e.g. filed ~5
  // weeks after period close), so it gets its own periodEnd entries in the union
  // below rather than being force-aligned to a fiscal period.
  const sharesOutstandingCover = resolveMetric(facts, "sharesOutstandingCover");

  const periods = new Set<string>([
    ...totalAssets.keys(),
    ...totalEquity.keys(),
    ...currentAssets.keys(),
    ...sharesOutstandingCover.keys(),
  ]);

  const rows: BalanceRow[] = [];
  for (const periodEnd of periods) {
    const assets = totalAssets.get(periodEnd)?.value ?? null;
    const gw     = goodwill.get(periodEnd)?.value     ?? null;
    const intg   = intangibles.get(periodEnd)?.value  ?? null;

    // goodwillAndIntangibles = goodwill + intangibles (null if both are null)
    const gwAndIntg =
      gw !== null || intg !== null ? (gw ?? 0) + (intg ?? 0) : null;

    // tangibleBookValue = totalAssets - goodwillAndIntangibles
    const tbv =
      assets !== null && gwAndIntg !== null ? assets - gwAndIntg : null;

    rows.push({
      ticker,
      periodEnd,
      periodType:             "quarterly",
      totalAssets:            roundBI(assets),
      currentAssets:          roundBI(currentAssets.get(periodEnd)?.value),
      cashAndEquivalents:     roundBI(cashAndEquiv.get(periodEnd)?.value),
      totalLiabilities:       roundBI(totalLiabilities.get(periodEnd)?.value),
      currentLiabilities:     roundBI(currentLiabilities.get(periodEnd)?.value),
      totalDebt:              roundBI(totalDebt.get(periodEnd)?.value),
      longTermDebt:           roundBI(longTermDebt.get(periodEnd)?.value),
      totalEquity:            roundBI(totalEquity.get(periodEnd)?.value),
      bookValuePerShare:      null, // derived in compute layer from totalEquity / shares
      tangibleBookValue:      roundBI(tbv),
      goodwillAndIntangibles: roundBI(gwAndIntg),
      // Same absolute floor as sharesDiluted (see MIN_PLAUSIBLE_SHARES) — cheap
      // protection against the same class of filer-side scale mistagging on this
      // concept too, even though it hasn't been observed here yet.
      sharesOutstandingCover: (() => {
        const v = sharesOutstandingCover.get(periodEnd)?.value;
        return v != null && v >= MIN_PLAUSIBLE_SHARES ? roundBI(v) : null;
      })(),
      fetchedAt,
    });
  }

  return rows;
}

function buildCashFlowRows(
  ticker: string,
  facts: CompanyFacts,
  fetchedAt: Date,
): CashFlowRow[] {
  const operatingCashFlow  = resolveMetric(facts, "operatingCashFlow");
  // capex is reported as positive in EDGAR (PaymentsTo…); normalize with abs() for safety
  const rawCapex           = resolveMetric(facts, "capitalExpenditures");
  const dividendsPaid      = resolveMetric(facts, "dividendsPaid");

  const periods = new Set<string>([
    ...operatingCashFlow.keys(),
    ...rawCapex.keys(),
  ]);

  const rows: CashFlowRow[] = [];
  for (const periodEnd of periods) {
    const meta =
      operatingCashFlow.get(periodEnd) ?? rawCapex.get(periodEnd)!;

    const ocf   = operatingCashFlow.get(periodEnd)?.value ?? null;
    const capex = rawCapex.get(periodEnd)?.value != null
      ? Math.abs(rawCapex.get(periodEnd)!.value)
      : null;

    // freeCashFlow = operatingCashFlow - capitalExpenditures (null if either is null)
    const fcf = ocf !== null && capex !== null ? ocf - capex : null;

    const divRaw = dividendsPaid.get(periodEnd)?.value;

    rows.push({
      ticker,
      periodEnd,
      periodType:          "quarterly",
      operatingCashFlow:   roundBI(ocf),
      capitalExpenditures: roundBI(capex),
      freeCashFlow:        roundBI(fcf),
      dividendsPaid:       divRaw != null ? Math.round(Math.abs(divRaw)) : null,
      fetchedAt,
    });
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Upsert helpers
// ---------------------------------------------------------------------------

async function upsertIncomeRows(allRows: IncomeRow[], preserveShares: Set<string> = new Set()): Promise<void> {
  // Rows outside the shares-validation window keep their stored shares_diluted on conflict
  // (a brand-new row still inserts with the incoming value, i.e. null — unchanged behavior).
  const normal = allRows.filter((r) => !preserveShares.has(r.periodEnd));
  const keep   = allRows.filter((r) => preserveShares.has(r.periodEnd));
  await upsertIncomeGroup(normal, false);
  await upsertIncomeGroup(keep, true);
}

async function upsertIncomeGroup(rows: IncomeRow[], keepStoredShares: boolean): Promise<void> {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 200) {
    await db
      .insert(incomeStatements)
      .values(rows.slice(i, i + 200))
      .onConflictDoUpdate({
        target: [
          incomeStatements.ticker,
          incomeStatements.periodEnd,
          incomeStatements.periodType,
        ],
        set: {
          fiscalYear:      rawSql`EXCLUDED.fiscal_year`,
          fiscalQuarter:   rawSql`EXCLUDED.fiscal_quarter`,
          revenue:         rawSql`EXCLUDED.revenue`,
          costOfRevenue:   rawSql`EXCLUDED.cost_of_revenue`,
          grossProfit:     rawSql`EXCLUDED.gross_profit`,
          operatingIncome: rawSql`EXCLUDED.operating_income`,
          ebitda:          rawSql`EXCLUDED.ebitda`,
          interestExpense: rawSql`EXCLUDED.interest_expense`,
          netIncome:       rawSql`EXCLUDED.net_income`,
          epsDiluted:      rawSql`EXCLUDED.eps_diluted`,
          sharesDiluted:   keepStoredShares
            ? rawSql`${incomeStatements.sharesDiluted}`
            : rawSql`EXCLUDED.shares_diluted`,
          fetchedAt:       rawSql`EXCLUDED.fetched_at`,
        },
      });
  }
}

async function upsertBalanceRows(rows: BalanceRow[]): Promise<void> {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 200) {
    await db
      .insert(balanceSheets)
      .values(rows.slice(i, i + 200))
      .onConflictDoUpdate({
        target: [
          balanceSheets.ticker,
          balanceSheets.periodEnd,
          balanceSheets.periodType,
        ],
        set: {
          totalAssets:            rawSql`EXCLUDED.total_assets`,
          currentAssets:          rawSql`EXCLUDED.current_assets`,
          cashAndEquivalents:     rawSql`EXCLUDED.cash_and_equivalents`,
          totalLiabilities:       rawSql`EXCLUDED.total_liabilities`,
          currentLiabilities:     rawSql`EXCLUDED.current_liabilities`,
          totalDebt:              rawSql`EXCLUDED.total_debt`,
          longTermDebt:           rawSql`EXCLUDED.long_term_debt`,
          totalEquity:            rawSql`EXCLUDED.total_equity`,
          tangibleBookValue:      rawSql`EXCLUDED.tangible_book_value`,
          goodwillAndIntangibles: rawSql`EXCLUDED.goodwill_and_intangibles`,
          sharesOutstandingCover: rawSql`EXCLUDED.shares_outstanding_cover`,
          fetchedAt:              rawSql`EXCLUDED.fetched_at`,
        },
      });
  }
}

async function upsertCashFlowRows(rows: CashFlowRow[]): Promise<void> {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 200) {
    await db
      .insert(cashFlows)
      .values(rows.slice(i, i + 200))
      .onConflictDoUpdate({
        target: [
          cashFlows.ticker,
          cashFlows.periodEnd,
          cashFlows.periodType,
        ],
        set: {
          operatingCashFlow:   rawSql`EXCLUDED.operating_cash_flow`,
          capitalExpenditures: rawSql`EXCLUDED.capital_expenditures`,
          freeCashFlow:        rawSql`EXCLUDED.free_cash_flow`,
          dividendsPaid:       rawSql`EXCLUDED.dividends_paid`,
          fetchedAt:           rawSql`EXCLUDED.fetched_at`,
        },
      });
  }
}

// ---------------------------------------------------------------------------
// Dry-run preview — what an upsert would change, and the resulting TTM metrics
// ---------------------------------------------------------------------------

type MetricSnap = {
  latestIncomePeriod: string | null;
  ttmPeriods: string[];          // the 4 income period_ends the current TTM window sums
  sharesOutstanding: number | null;
  marketCap: number | null;
  pe_ttm: number | null;
  gross_margin: number | null;
  operating_margin: number | null;
  revenue_growth_yoy: number | null;
  netIncomeTtm: number | null;
};
type Preview = {
  ticker: string;
  newRows: { income: number; balance: number; cashFlow: number };
  changedRows: { income: number; balance: number; cashFlow: number };
  changedFields: Record<string, number>;
  before: MetricSnap;
  after: MetricSnap;
};
const previews: Preview[] = [];

const prefix = (p: string, o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [p + k, v]));
const sameNum = (a: unknown, b: unknown) => (a == null && b == null) || (a != null && b != null && Number(a) === Number(b));

function diffRows<T extends { periodEnd: string }>(dbRows: T[], newRows: T[], fields: (keyof T)[]) {
  const dbByPe = new Map(dbRows.map((r) => [r.periodEnd, r]));
  let added = 0, changed = 0;
  const changedFields: Record<string, number> = {};
  for (const n of newRows) {
    const o = dbByPe.get(n.periodEnd);
    if (!o) { added++; continue; }
    const diff = fields.filter((f) => !sameNum(o[f], n[f]));
    if (diff.length) { changed++; for (const f of diff) changedFields[`${String(f)}${o[f] == null ? "(was null)" : n[f] == null ? "(→null)" : ""}`] = (changedFields[`${String(f)}${o[f] == null ? "(was null)" : n[f] == null ? "(→null)" : ""}`] ?? 0) + 1; }
  }
  return { added, changed, changedFields };
}

// Upsert semantics: new rows overwrite same-period rows, nothing is ever deleted.
function mergeUpsert<T extends { periodEnd: string }>(dbRows: T[], newRows: T[]): T[] {
  const m = new Map(dbRows.map((r) => [r.periodEnd, r]));
  for (const n of newRows) m.set(n.periodEnd, { ...m.get(n.periodEnd), ...n } as T);
  return [...m.values()].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
}

// Mirrors compute-scores.ts's sharesOutstanding sync (cover ≤200d, diluted ≤450d,
// 0.2–5x cross-check, ≥1M floor, 0.1–10x relative guard vs the current value).
function simulateShares(bs: BalanceRow[], inc: IncomeRow[], current: number | null): number | null {
  const day = (d: string) => (Date.now() - new Date(d).getTime()) / 86_400_000;
  const cover = bs.find((r) => r.sharesOutstandingCover != null && r.sharesOutstandingCover > 0 && day(r.periodEnd) <= 200)?.sharesOutstandingCover ?? null;
  const diluted = inc.find((r) => r.sharesDiluted != null && r.sharesDiluted > 0 && day(r.periodEnd) <= 450)?.sharesDiluted ?? null;
  const cand = cover != null && diluted != null
    ? (cover >= diluted * 0.2 && cover <= diluted * 5 ? cover : diluted)
    : cover ?? diluted;
  if (cand == null || cand < 1_000_000) return current;
  if (current != null && (cand < current * 0.1 || cand > current * 10)) return current;
  return cand;
}

async function previewTicker(ticker: string, incNewRaw: IncomeRow[], bsNew: BalanceRow[], cfNew: CashFlowRow[], preserveShares: Set<string>): Promise<Preview> {
  const [incDb, bsDb, cfDb, priceRow, secRow] = await Promise.all([
    db.select().from(incomeStatements).where(and(eq(incomeStatements.ticker, ticker), eq(incomeStatements.periodType, "quarterly"))).orderBy(desc(incomeStatements.periodEnd)),
    db.select().from(balanceSheets).where(and(eq(balanceSheets.ticker, ticker), eq(balanceSheets.periodType, "quarterly"))).orderBy(desc(balanceSheets.periodEnd)),
    db.select().from(cashFlows).where(and(eq(cashFlows.ticker, ticker), eq(cashFlows.periodType, "quarterly"))).orderBy(desc(cashFlows.periodEnd)),
    db.select({ close: prices.close }).from(prices).where(eq(prices.ticker, ticker)).orderBy(desc(prices.date)).limit(1),
    db.select({ shares: securities.sharesOutstanding }).from(securities).where(eq(securities.ticker, ticker)).limit(1),
  ]);
  type Sel<T> = T & { periodEnd: string };
  const inc0 = incDb as Sel<IncomeRow>[], bs0 = bsDb as Sel<BalanceRow>[], cf0 = cfDb as Sel<CashFlowRow>[];
  // Model upsertIncomeRows exactly: preserved periods keep the stored shares_diluted on conflict.
  const incDbByPe = new Map(inc0.map((r) => [r.periodEnd, r]));
  const incNew = incNewRaw.map((r) =>
    preserveShares.has(r.periodEnd) && incDbByPe.has(r.periodEnd)
      ? { ...r, sharesDiluted: incDbByPe.get(r.periodEnd)!.sharesDiluted }
      : r);
  const inc1 = mergeUpsert(inc0, incNew as Sel<IncomeRow>[]);
  const bs1 = mergeUpsert(bs0, bsNew as Sel<BalanceRow>[]);
  const cf1 = mergeUpsert(cf0, cfNew as Sel<CashFlowRow>[]);
  const price = priceRow[0]?.close ?? null;
  const curShares = secRow[0]?.shares ?? null;

  const snap = (inc: Sel<IncomeRow>[], bs: Sel<BalanceRow>[], cf: Sel<CashFlowRow>[], shares: number | null): MetricSnap => {
    const ttm = buildTtmMetrics(ticker, inc.slice(0, 16) as never, bs as never, cf as never, price, shares);
    const m = computeRawMetrics(ttm, []);
    return {
      latestIncomePeriod: inc[0]?.periodEnd ?? null,
      ttmPeriods: inc.slice(0, 4).map((r) => r.periodEnd),
      sharesOutstanding: shares,
      marketCap: ttm.marketCap,
      pe_ttm: m.pe_ttm,
      gross_margin: m.gross_margin,
      operating_margin: m.operating_margin,
      revenue_growth_yoy: m.revenue_growth_yoy,
      netIncomeTtm: ttm.current.netIncome,
    };
  };

  const incFields: (keyof IncomeRow)[] = ["revenue", "costOfRevenue", "grossProfit", "operatingIncome", "ebitda", "interestExpense", "netIncome", "epsDiluted", "sharesDiluted"];
  const bsFields: (keyof BalanceRow)[] = ["totalAssets", "currentAssets", "cashAndEquivalents", "totalLiabilities", "currentLiabilities", "totalDebt", "longTermDebt", "totalEquity", "tangibleBookValue", "goodwillAndIntangibles", "sharesOutstandingCover"];
  const cfFields: (keyof CashFlowRow)[] = ["operatingCashFlow", "capitalExpenditures", "freeCashFlow", "dividendsPaid"];
  const di = diffRows(inc0, incNew as Sel<IncomeRow>[], incFields);
  const db_ = diffRows(bs0, bsNew as Sel<BalanceRow>[], bsFields);
  const dc = diffRows(cf0, cfNew as Sel<CashFlowRow>[], cfFields);

  return {
    ticker,
    newRows: { income: di.added, balance: db_.added, cashFlow: dc.added },
    changedRows: { income: di.changed, balance: db_.changed, cashFlow: dc.changed },
    changedFields: { ...prefix("is.", di.changedFields), ...prefix("bs.", db_.changedFields), ...prefix("cf.", dc.changedFields) },
    before: snap(inc0, bs0, cf0, curShares),
    after: snap(inc1, bs1, cf1, simulateShares(bs1, inc1, curShares)),
  };
}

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

  const { rows: incomeRows, preserveShares } = buildIncomeRows(ticker, facts, fetchedAt);
  const balanceRows  = buildBalanceRows(ticker, facts, fetchedAt);
  const cashFlowRows = buildCashFlowRows(ticker, facts, fetchedAt);

  if (incomeRows.length === 0 && balanceRows.length === 0 && cashFlowRows.length === 0) {
    console.warn(`  [skip] ${ticker}: EDGAR returned no quarterly facts`);
    return "no-data";
  }

  if (dryRun) {
    try {
      previews.push(await previewTicker(ticker, incomeRows, balanceRows, cashFlowRows, preserveShares));
    } catch (err) {
      console.error(`  [preview-error] ${ticker}: ${(err as Error).message?.slice(0, 120)}`);
      return "error";
    }
    return "ok";
  }

  try {
    await Promise.all([
      upsertIncomeRows(incomeRows, preserveShares),
      upsertBalanceRows(balanceRows),
      upsertCashFlowRows(cashFlowRows),
    ]);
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
