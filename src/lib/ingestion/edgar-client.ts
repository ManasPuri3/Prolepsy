// EDGAR XBRL API client.
//
// Rate limit: SEC asks for ≤ 10 req/sec. We target ~6 req/sec (170ms delay).
// No daily request budget — full 1,500-ticker seed runs in ~45 minutes.
//
// User-Agent: SEC requires identifying information. Set EDGAR_USER_AGENT in
// .env.local. Format: "AppName contact@example.com"
// Example:  EDGAR_USER_AGENT=Prolepsy research@example.com

const EDGAR_BASE = "https://data.sec.gov/api/xbrl/companyfacts";
const EDGAR_DELAY_MS = 170;
const USER_AGENT =
  process.env.EDGAR_USER_AGENT?.trim() ?? "Prolepsy research@example.com";

// ---------------------------------------------------------------------------
// Raw EDGAR response types (only fields we consume)
// ---------------------------------------------------------------------------

type RawFact = {
  start?: string;  // period start — present for flow items, absent for snapshots
  end: string;     // period end date YYYY-MM-DD → our period_end
  val: number;
  accn: string;    // accession number
  fy: number;      // fiscal year
  fp: string;      // 'Q1'|'Q2'|'Q3'|'Q4'|'FY'|'H1'|'H2'
  form: string;    // '10-Q'|'10-Q/A'|'10-K'|…
  filed: string;   // filing date YYYY-MM-DD
  frame?: string;  // e.g. 'CY2023Q2' — not always present
};

type ConceptGroup = {
  label: string;
  units: Record<string, RawFact[]>;
};

export type CompanyFacts = {
  cik: number;
  entityName: string;
  facts: {
    "us-gaap"?: Record<string, ConceptGroup>;
    "ifrs-full"?: Record<string, ConceptGroup>;
    dei?: Record<string, ConceptGroup>;
  };
};

// ---------------------------------------------------------------------------
// Extracted, deduplicated fact — what callers receive
// ---------------------------------------------------------------------------

export type PeriodFact = {
  periodEnd: string;     // YYYY-MM-DD
  value: number;
  fiscalYear: number;
  fiscalQuarter: number; // 1–4
  filedDate: string;     // YYYY-MM-DD — most recent filing for this period
};

// ---------------------------------------------------------------------------
// XBRL concept priority lists
//
// For each logical metric, list EDGAR concept names in descending preference.
// The first concept found in the company's data is used.
// Derived metrics (ebitda, freeCashFlow, tangibleBookValue) are not fetched —
// they are computed in seed-fundamentals.ts from component values.
// ---------------------------------------------------------------------------

export const XBRL_CONCEPT_PRIORITIES: Record<string, string[]> = {
  // Income statement
  revenue: [
    "Revenues",
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "SalesRevenueNet",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
    "SalesRevenueGoodsNet",
    "RevenuesNetOfInterestExpense", // banks
  ],
  costOfRevenue: [
    "CostOfGoodsAndServicesSold",
    "CostOfRevenue",
    "CostOfGoodsSold",
    "CostOfServices",
  ],
  grossProfit: ["GrossProfit"],
  operatingIncome: ["OperatingIncomeLoss"],
  interestExpense: [
    "InterestExpense",
    "InterestAndDebtExpense",
    "InterestExpenseDebt",
    "InterestExpenseNonoperating",
    "InterestCostsIncurred",
  ],
  netIncome: [
    "NetIncomeLoss",
    "NetIncomeLossAvailableToCommonStockholdersBasic",
    "ProfitLoss",
  ],
  epsDiluted: ["EarningsPerShareDiluted"],
  sharesDiluted: ["WeightedAverageNumberOfDilutedSharesOutstanding"],

  // Balance sheet
  totalAssets: ["Assets"],
  currentAssets: ["AssetsCurrent"],
  cashAndEquivalents: [
    "CashAndCashEquivalentsAtCarryingValue",
    "CashCashEquivalentsAndShortTermInvestments",
    "CashAndCashEquivalents",
  ],
  totalLiabilities: ["Liabilities"],
  currentLiabilities: ["LiabilitiesCurrent"],
  totalDebt: [
    "DebtAndCapitalLeaseObligations",
    "LongTermDebtAndCapitalLeaseObligations",
    "LongTermDebt",
  ],
  longTermDebt: [
    "LongTermDebt",
    "LongTermDebtNoncurrent",
    "LongTermDebtAndCapitalLeaseObligations",
  ],
  totalEquity: [
    "StockholdersEquity",
    "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
    "LiabilitiesAndStockholdersEquity", // fallback — subtract liabilities separately
  ],
  goodwill: ["Goodwill"],
  intangibles: [
    "IntangibleAssetsNetExcludingGoodwill",
    "FiniteLivedIntangibleAssetsNet",
  ],

  // Cash flow
  operatingCashFlow: ["NetCashProvidedByUsedInOperatingActivities"],
  // PaymentsToAcquire… is always reported as a positive number in EDGAR.
  capitalExpenditures: [
    "PaymentsToAcquirePropertyPlantAndEquipment",
    "PaymentsToAcquireProductiveAssets",
  ],
  dividendsPaid: [
    "PaymentsOfDividends",
    "PaymentsOfDividendsCommonStock",
    "PaymentsOfDividendsAndDividendEquivalentsOnCommonStockAndPreferredStock",
  ],
  // D&A — fetched from cash flow section for EBITDA derivation
  depreciationAndAmortization: [
    "DepreciationDepletionAndAmortization",
    "DepreciationAndAmortization",
    "Depreciation",
  ],

  // Point-in-time share count as of the filing's cover-page date (dei namespace,
  // not us-gaap). This is the correct input for market cap — see the schema.ts
  // comment on balanceSheets.sharesOutstandingCover for why sharesDiluted (a
  // weighted average over the reporting quarter) is the wrong concept for that
  // purpose. A required disclosure on every 10-Q/10-K cover page, so coverage
  // should be broad. Always a snapshot fact (no `start` date), so it's routed
  // through extractFacts' snapshot path — no dechaining, no NON_ADDITIVE_METRICS
  // entry needed.
  sharesOutstandingCover: ["EntityCommonStockSharesOutstanding"],
};

// Which unit key to read for each metric
const UNIT_TYPE: Record<string, string> = {
  epsDiluted: "USD/shares",
  sharesDiluted: "shares",
  sharesOutstandingCover: "shares",
};

// Which XBRL namespace each concept lives in. Defaults to us-gaap/ifrs-full
// (financial-statement concepts); dei holds cover-page/entity-level facts.
const CONCEPT_NAMESPACE: Record<string, "dei"> = {
  sharesOutstandingCover: "dei",
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function formatCik(cik: string): string {
  // Strip non-digits, zero-pad to 10, prepend 'CIK'
  return `CIK${cik.replace(/\D/g, "").padStart(10, "0")}`;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// Derive fiscal quarter (1–4) from the fp string
function fpToQuarter(fp: string): number | null {
  const map: Record<string, number> = { Q1: 1, Q2: 2, Q3: 3, Q4: 4 };
  return map[fp] ?? null;
}

function daysBetween(start: string, end: string): number {
  return (new Date(end).getTime() - new Date(start).getTime()) / (1000 * 60 * 60 * 24);
}

// Duration > 130 days → cumulative YTD, not a standalone quarter.
// A genuine Q1 runs ~89 days; a YTD H1 runs ~181 days. The gap is wide.
const YTD_THRESHOLD_DAYS = 130;

// Concepts that represent a per-period AVERAGE or RATIO — weighted-average share
// counts, per-share earnings — rather than a genuinely additive flow (revenue, net
// income, cash flow). YTD "dechaining" (standalone = YTD − prevYTD) is only valid
// for additive flows, where a quarter's contribution really is the arithmetic
// difference between cumulative totals. Averages are not linear that way: two
// YTD-average facts of similar magnitude subtract to a near-zero residual, not a
// meaningful standalone value. This produced values like Micron's diluted share
// count coming out as "2,000,000" (vs. an actual ~1.14 billion) — H1 and 9M weighted-
// average share counts are nearly identical, so the subtraction almost fully cancels.
//
// EDGAR filers reliably tag a genuine standalone-duration ("3 months ended") fact for
// these concepts alongside the YTD one (confirmed against raw MU/company-concept data),
// so the fix is simply: never dechain these — only accept facts whose own reported
// duration is already a standalone quarter, and drop longer-duration (YTD) facts
// rather than deriving a value from them.
const NON_ADDITIVE_METRICS = new Set(["sharesDiluted", "epsDiluted"]);

/**
 * Extract and deduplicate quarterly facts for a single concept, handling the
 * common EDGAR reporting pattern where cash-flow items are published as
 * cumulative year-to-date (YTD) totals rather than standalone quarterly amounts.
 *
 * Grouping strategy: group flow facts by `f.start` (the period start date) rather
 * than by `f.fy`. EDGAR's `fy` field reflects the filing calendar year and is
 * unreliable for chain grouping — a single 10-Q filing includes both the current
 * period and comparative prior-year data, both tagged with the same (fy, fp).
 * Grouping by `f.start` correctly identifies the YTD accumulation chain: all
 * periods that share a start date belong to the same fiscal year's chain.
 *
 * Deduplication: for each unique (start, end) period, keep the most-recently-filed
 * fact before derivation. This preserves current-period data and comparison-period
 * data independently.
 *
 * Chain derivation (additive concepts only — see NON_ADDITIVE_METRICS above):
 * within each FY chain sorted by duration ascending,
 *   Q1 standalone (~90d)  → value as-is; initializes prevYtdValue
 *   Q2 YTD (~180d)        → standalone = YTD - prevYtdValue; updates prevYtdValue
 *   Q3 YTD (~270d)        → standalone = YTD - prevYtdValue; updates prevYtdValue
 *   FY annual (~365d)     → standalone Q4 = annual - prevYtdValue; maps fp→Q4
 *
 * Non-additive concepts skip dechaining entirely: only facts whose own duration is
 * already ≤130 days are accepted directly. A pure-annual fact (e.g. Q4 derived only
 * from a 10-K, with no standalone "3 months ended" counterpart filed) yields no
 * value for that quarter rather than a fabricated one — see buildTtmMetrics' null-
 * propagation policy, which this mirrors.
 */
function extractFacts(
  conceptGroup: ConceptGroup,
  unitKey: string,
  additive: boolean,
): PeriodFact[] {
  const raw: RawFact[] = conceptGroup.units[unitKey] ?? [];

  // Accept quarterly 10-Q/10-Q/A filings (fp=Q1–Q4) and annual 10-K/10-K/A
  // filings (fp=FY). Annual facts are used solely to derive Q4 standalone values.
  const eligible = raw.filter(
    (f) =>
      ((f.form === "10-Q" || f.form === "10-Q/A") &&
        (f.fp === "Q1" || f.fp === "Q2" || f.fp === "Q3" || f.fp === "Q4")) ||
      ((f.form === "10-K" || f.form === "10-K/A") && f.fp === "FY"),
  );

  // Separate balance sheet snapshots (no start date) from flow items (have start).
  const snapshots: RawFact[] = [];
  const flowItems: RawFact[] = [];
  for (const f of eligible) {
    (f.start ? flowItems : snapshots).push(f);
  }

  // Snapshots: deduplicate by period_end, most-recently-filed wins.
  const snapshotMap = new Map<string, RawFact>();
  for (const f of snapshots) {
    const existing = snapshotMap.get(f.end);
    if (!existing || f.filed > existing.filed) snapshotMap.set(f.end, f);
  }

  // Flow items: deduplicate by (start, end) — the actual period boundaries.
  // This correctly separates current-period data from comparison-period data
  // included in the same filing (which have different start/end but same fy/fp).
  const byStartEnd = new Map<string, RawFact>();
  for (const f of flowItems) {
    const key = `${f.start}~${f.end}`;
    const existing = byStartEnd.get(key);
    if (!existing || f.filed > existing.filed) byStartEnd.set(key, f);
  }

  // Group deduplicated flow facts by fiscal-year start date.
  // All facts with the same start date form a single YTD chain.
  const byFyStart = new Map<string, RawFact[]>();
  for (const f of byStartEnd.values()) {
    const key = f.start!;
    if (!byFyStart.has(key)) byFyStart.set(key, []);
    byFyStart.get(key)!.push(f);
  }

  const resultMap = new Map<string, PeriodFact>();

  // Balance sheet snapshots: add directly (point-in-time, no chain needed).
  for (const [periodEnd, f] of snapshotMap) {
    const q = f.fp === "FY" ? 4 : fpToQuarter(f.fp);
    if (q === null) continue;
    resultMap.set(periodEnd, {
      periodEnd,
      value:         f.val,
      fiscalYear:    f.fy,
      fiscalQuarter: q,
      filedDate:     f.filed,
    });
  }

  // Flow item chains: derive standalone quarterly values from YTD amounts
  // (additive concepts) or accept only already-standalone facts (non-additive).
  for (const fyFacts of byFyStart.values()) {
    // Sort by duration ascending: shorter = earlier quarter in the YTD chain.
    fyFacts.sort(
      (a, b) => daysBetween(a.start!, a.end) - daysBetween(b.start!, b.end),
    );

    // prevYtdValue: the cumulative total at the end of the previous step.
    // Standalone Q1 initializes this; each subsequent YTD step updates it.
    // Unused for non-additive concepts (no dechaining performed).
    let prevYtdValue: number | null = null;

    for (const f of fyFacts) {
      const duration = daysBetween(f.start!, f.end);
      const isStandalone = duration <= YTD_THRESHOLD_DAYS;

      let standaloneValue: number;
      if (isStandalone) {
        // Standalone quarterly (≤130 days). fp reliably identifies the quarter.
        standaloneValue = f.val;
        prevYtdValue = f.val; // Q1 YTD total = Q1 standalone value
      } else if (additive) {
        // YTD cumulative, additive concept. Q1 standalone must appear first
        // to seed prevYtdValue.
        if (prevYtdValue === null) continue; // chain broken — skip
        standaloneValue = f.val - prevYtdValue;
        prevYtdValue = f.val; // advance to current YTD total
      } else {
        // YTD cumulative, non-additive (average/ratio) concept — cannot be
        // dechained by subtraction (see NON_ADDITIVE_METRICS). Drop it; a
        // standalone fact for this period, if EDGAR has one, wins instead.
        continue;
      }

      // fp='FY' from 10-K → derived Q4 standalone (annual - 9M). Only reachable
      // for additive concepts — non-additive FY facts are always dropped above.
      const effectiveFp = f.fp === "FY" ? "Q4" : f.fp;
      const q = fpToQuarter(effectiveFp);
      if (q === null) continue;

      const existing = resultMap.get(f.end);
      if (!existing || f.filed > existing.filedDate) {
        resultMap.set(f.end, {
          periodEnd:     f.end,
          value:         standaloneValue,
          fiscalYear:    f.fy,
          fiscalQuarter: q,
          filedDate:     f.filed,
        });
      }
    }
  }

  const results = [...resultMap.values()];
  results.sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  return results;
}

// Merge facts from all concepts in priority order.
// Some companies use different concept names for the same metric across reporting periods
// (e.g., AAPL switched from "Revenues" to "RevenueFromContractWithCustomerExcludingAssessedTax"
// after ASC 606). Merging ensures continuous coverage rather than discarding recent data when
// an older concept also has historical facts. Most-recently-filed wins per period_end.
// `concept` in the return value is the first concept that contributed any rows.
function resolveByPriority(
  facts: CompanyFacts,
  metricKey: string,
): { rows: PeriodFact[]; concept: string | null } {
  const concepts = XBRL_CONCEPT_PRIORITIES[metricKey];
  if (!concepts) return { rows: [], concept: null };

  const unitKey = UNIT_TYPE[metricKey] ?? "USD";
  const additive = !NON_ADDITIVE_METRICS.has(metricKey);
  const namespace =
    CONCEPT_NAMESPACE[metricKey] === "dei"
      ? facts.facts.dei ?? {}
      : facts.facts["us-gaap"] ?? facts.facts["ifrs-full"] ?? {};

  const merged = new Map<string, PeriodFact>();
  let winningConcept: string | null = null;

  for (const concept of concepts) {
    const group = namespace[concept];
    if (!group) continue;
    const rows = extractFacts(group, unitKey, additive);
    if (rows.length === 0) continue;
    if (!winningConcept) winningConcept = concept;
    for (const row of rows) {
      const existing = merged.get(row.periodEnd);
      if (!existing || row.filedDate > existing.filedDate) {
        merged.set(row.periodEnd, row);
      }
    }
  }

  return { rows: [...merged.values()], concept: winningConcept };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Fetch company facts JSON from EDGAR. Returns null on 404 or error. */
export async function fetchCompanyFacts(
  cik: string,
): Promise<CompanyFacts | null> {
  await sleep(EDGAR_DELAY_MS);
  const url = `${EDGAR_BASE}/${formatCik(cik)}.json`;

  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    },
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    console.error(`  EDGAR ${res.status} for CIK ${cik}`);
    return null;
  }

  return res.json() as Promise<CompanyFacts>;
}

// ---------------------------------------------------------------------------
// Strict fetches for the incremental refresh (scripts/refresh-fundamentals.ts)
//
// Unlike fetchCompanyFacts above, these distinguish "doesn't exist" (404 → null) from
// "couldn't fetch" (throws after retries), so a transient SEC error leaves a filing
// pending for the next run instead of looking like a company with no data.
// ---------------------------------------------------------------------------

const EDGAR_ARCHIVES = "https://www.sec.gov/Archives/edgar";
const EDGAR_RETRIES = 3;

async function edgarGet(url: string, accept: string): Promise<Response | null> {
  let lastError = "";
  for (let attempt = 0; attempt <= EDGAR_RETRIES; attempt++) {
    await sleep(attempt === 0 ? EDGAR_DELAY_MS : 1000 * 2 ** attempt);
    let res: Response;
    try {
      res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: accept } });
    } catch (err) {
      lastError = `network error: ${(err as Error).message}`;
      continue;
    }
    if (res.status === 404) return null;
    if (res.ok) return res;
    lastError = `HTTP ${res.status}`;
    if (res.status !== 429 && res.status < 500) break; // not retryable
  }
  throw new Error(`EDGAR ${lastError} for ${url}`);
}

/** Company facts JSON; null when EDGAR has none for this CIK (404). Throws on fetch failure. */
export async function fetchCompanyFactsStrict(cik: string): Promise<CompanyFacts | null> {
  const res = await edgarGet(`${EDGAR_BASE}/${formatCik(cik)}.json`, "application/json");
  return res ? ((await res.json()) as CompanyFacts) : null;
}

/** File names in a daily-index quarter directory; null if that quarter has no directory yet. */
export async function fetchDailyIndexListing(year: number, quarter: number): Promise<string[] | null> {
  const res = await edgarGet(`${EDGAR_ARCHIVES}/daily-index/${year}/QTR${quarter}/index.json`, "application/json");
  if (!res) return null;
  const body = (await res.json()) as { directory?: { item?: { name?: string }[] } };
  return (body.directory?.item ?? []).map((i) => i.name ?? "").filter(Boolean);
}

/** One day's master index (pipe-delimited); null if no index exists for that date. */
export async function fetchMasterIndex(date: string): Promise<string | null> {
  const [y, m, d] = date.split("-");
  const quarter = Math.ceil(Number(m) / 3);
  const res = await edgarGet(`${EDGAR_ARCHIVES}/daily-index/${y}/QTR${quarter}/master.${y}${m}${d}.idx`, "text/plain");
  return res ? res.text() : null;
}

/** Every accession number that contributed at least one fact to this companyfacts document. */
export function companyFactsAccessions(facts: CompanyFacts): Set<string> {
  const out = new Set<string>();
  for (const taxonomy of Object.values(facts.facts ?? {})) {
    for (const concept of Object.values(taxonomy ?? {})) {
      for (const unitFacts of Object.values(concept.units ?? {})) {
        for (const f of unitFacts) if (f.accn) out.add(f.accn);
      }
    }
  }
  return out;
}

/**
 * Resolve a metric and return both the period data and which XBRL concept
 * was actually used. Useful for auditing priority-list fallbacks.
 */
export function resolveMetricFull(
  facts: CompanyFacts,
  metricKey: string,
): { data: Map<string, PeriodFact>; concept: string | null } {
  const { rows, concept } = resolveByPriority(facts, metricKey);
  return { data: new Map(rows.map((r) => [r.periodEnd, r])), concept };
}

/**
 * Resolve a logical metric to its quarterly period facts.
 * Returns a Map<periodEnd, PeriodFact> — one entry per distinct quarter.
 */
export function resolveMetric(
  facts: CompanyFacts,
  metricKey: string,
): Map<string, PeriodFact> {
  return resolveByPriority(facts, metricKey).rows.reduce(
    (m, r) => m.set(r.periodEnd, r),
    new Map<string, PeriodFact>(),
  );
}
