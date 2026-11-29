# Prolepsy — Equity Research Screener: Implementation Plan

## Product Goal

A simple, reliable, explainable research tool. The user searches for a stock, understands it quickly,
and compares it to relevant peers. Every design decision should serve that experience.

The system is a cross-sectional comparison engine, not a predictive model or backtesting platform.
Scores are peer-relative percentile rankings, not probability estimates or alpha signals.

---

## What Is Explicitly Out of Scope for MVP

- Information Coefficient (IC) or any return-predictive validation
- Factor orthogonalization
- Redis or any caching layer beyond what Next.js provides
- Separate Python microservice or data workers
- Insider trading or alternative data ingestion
- Authentication, user accounts, portfolios, or watchlists
- Complex peer group fallback cascades

These are reasonable future features. They are not what makes the product valuable.

---

## Tech Stack

| Layer | Choice | Rationale |
|---|---|---|
| Framework | Next.js 14 (App Router) | Full-stack: API routes + frontend in one repo |
| Language | TypeScript throughout | Unified codebase, shared types |
| Database | Supabase (managed Postgres) | Management UI useful for data inspection |
| ORM | Drizzle ORM | Raw SQL ergonomics for cross-sectional queries |
| Script runner | `tsx` | Run TypeScript scripts without a build step |
| Styling | Tailwind CSS + shadcn/ui | Fast, consistent, polished UI components |
| Charts | Recharts or Visx | Radar chart, bar charts for factor scores |

**FMP API constraint:** Free tier = 250 requests/day. Fundamentals route around this via
SEC EDGAR (no daily limit). FMP handles profiles and GICS classification only (one-time, at
universe seed). **Live prices and historical price data come from Yahoo Finance** (`yahoo-finance2`,
no API key) — see "Market Data Architecture" below. This is a deviation from FMP/Tiingo/Finnhub
approaches tried earlier in the project; Yahoo Finance is now the single price/quote provider.

---

## Directory Structure

```
prolepsy/
├── src/
│   ├── app/
│   │   ├── page.tsx                       # Search / landing
│   │   ├── equity/[ticker]/page.tsx        # Stock detail
│   │   ├── compare/page.tsx               # Side-by-side peer comparison
│   │   └── api/
│   │       ├── equities/[ticker]/route.ts
│   │       ├── equities/search/route.ts
│   │       ├── screener/route.ts
│   │       └── peer-groups/route.ts
│   ├── components/
│   │   ├── RadarChart.tsx                 # Factor score radar
│   │   ├── FactorScoreBar.tsx             # Single factor score + completeness
│   │   ├── MetricBreakdown.tsx            # Sub-metric table with raw values
│   │   ├── ValuationNarrative.tsx         # Rule-based text explanation
│   │   └── PeerComparison.tsx             # Side-by-side company cards
│   ├── lib/
│   │   ├── db/
│   │   │   ├── client.ts
│   │   │   └── schema.ts
│   │   ├── factors/
│   │   │   ├── definitions.ts             # Versioned metric + factor registry
│   │   │   ├── ttm.ts                     # TTM aggregation from quarterly data
│   │   │   ├── raw-metrics.ts             # Raw metric computation per company
│   │   │   ├── peers.ts                   # Peer group resolution
│   │   │   ├── normalize.ts               # Percentile computation within peer groups
│   │   │   ├── scores.ts                  # Factor score aggregation + completeness
│   │   │   └── narrative.ts               # Rule-based valuation explanation text
│   │   └── ingestion/
│   │       ├── fmp-client.ts                  # universe seed only (profiles, GICS)
│   │       ├── edgar-client.ts
│   │       └── universe.ts
│   ├── yahoo-finance.ts                       # single interface for all market data
│   └── types/index.ts
├── scripts/
│   ├── seed-universe.ts
│   ├── seed-fundamentals.ts
│   ├── compute-scores.ts                      # daily batch: Yahoo Finance → factor_scores + price snapshot
│   └── lock.ts                                # generic job lock, used by compute-scores.ts
├── migrations/
├── drizzle.config.ts
└── .env.local
```

---

## Database Schema

File: `src/lib/db/schema.ts`

```typescript
import { pgTable, varchar, smallint, integer, bigint, boolean,
         doublePrecision, date, timestamp, serial, jsonb,
         primaryKey, unique } from 'drizzle-orm/pg-core';

export const securities = pgTable('securities', {
  ticker:            varchar('ticker', { length: 10 }).primaryKey(),
  name:              varchar('name', { length: 255 }).notNull(),
  exchange:          varchar('exchange', { length: 50 }),
  gicsSector:        varchar('gics_sector', { length: 100 }),
  gicsSectorCode:    smallint('gics_sector_code'),
  gicsIndustryGroup: varchar('gics_industry_group', { length: 100 }),
  gicsIndustry:      varchar('gics_industry', { length: 100 }),
  gicsSubIndustry:   varchar('gics_sub_industry', { length: 100 }),
  sizeBucket:        varchar('size_bucket', { length: 10 }),  // large | mid | small
  sharesOutstanding: bigint('shares_outstanding', { mode: 'number' }),
  cik:               varchar('cik', { length: 20 }),
  isActive:          boolean('is_active').default(true),
  profileUpdatedAt:  timestamp('profile_updated_at', { withTimezone: true }),
  createdAt:         timestamp('created_at', { withTimezone: true }).defaultNow(),
});

export const prices = pgTable('prices', {
  ticker:   varchar('ticker', { length: 10 }).references(() => securities.ticker),
  date:     date('date').notNull(),
  open:     doublePrecision('open'),
  high:     doublePrecision('high'),
  low:      doublePrecision('low'),
  close:    doublePrecision('close'),
  adjClose: doublePrecision('adj_close'),
  volume:   bigint('volume', { mode: 'number' }),
}, (t) => ({ pk: primaryKey({ columns: [t.ticker, t.date] }) }));

export const incomeStatements = pgTable('income_statements', {
  ticker:          varchar('ticker', { length: 10 }).references(() => securities.ticker),
  periodEnd:       date('period_end').notNull(),
  periodType:      varchar('period_type', { length: 10 }).notNull(),
  fiscalYear:      integer('fiscal_year'),
  fiscalQuarter:   smallint('fiscal_quarter'),
  revenue:         bigint('revenue', { mode: 'number' }),
  costOfRevenue:   bigint('cost_of_revenue', { mode: 'number' }),
  grossProfit:     bigint('gross_profit', { mode: 'number' }),
  operatingIncome: bigint('operating_income', { mode: 'number' }),
  ebitda:          bigint('ebitda', { mode: 'number' }),
  interestExpense: bigint('interest_expense', { mode: 'number' }),
  netIncome:       bigint('net_income', { mode: 'number' }),
  epsDiluted:      doublePrecision('eps_diluted'),
  sharesDiluted:   bigint('shares_diluted', { mode: 'number' }),
  fetchedAt:       timestamp('fetched_at', { withTimezone: true }),
}, (t) => ({ pk: primaryKey({ columns: [t.ticker, t.periodEnd, t.periodType] }) }));

export const balanceSheets = pgTable('balance_sheets', {
  ticker:                 varchar('ticker', { length: 10 }).references(() => securities.ticker),
  periodEnd:              date('period_end').notNull(),
  periodType:             varchar('period_type', { length: 10 }).notNull(),
  totalAssets:            bigint('total_assets', { mode: 'number' }),
  currentAssets:          bigint('current_assets', { mode: 'number' }),
  cashAndEquivalents:     bigint('cash_and_equivalents', { mode: 'number' }),
  totalLiabilities:       bigint('total_liabilities', { mode: 'number' }),
  currentLiabilities:     bigint('current_liabilities', { mode: 'number' }),
  totalDebt:              bigint('total_debt', { mode: 'number' }),
  longTermDebt:           bigint('long_term_debt', { mode: 'number' }),
  totalEquity:            bigint('total_equity', { mode: 'number' }),
  bookValuePerShare:      doublePrecision('book_value_per_share'),
  tangibleBookValue:      bigint('tangible_book_value', { mode: 'number' }),
  goodwillAndIntangibles: bigint('goodwill_and_intangibles', { mode: 'number' }),
  fetchedAt:              timestamp('fetched_at', { withTimezone: true }),
}, (t) => ({ pk: primaryKey({ columns: [t.ticker, t.periodEnd, t.periodType] }) }));

export const cashFlows = pgTable('cash_flow_statements', {
  ticker:              varchar('ticker', { length: 10 }).references(() => securities.ticker),
  periodEnd:           date('period_end').notNull(),
  periodType:          varchar('period_type', { length: 10 }).notNull(),
  operatingCashFlow:   bigint('operating_cash_flow', { mode: 'number' }),
  capitalExpenditures: bigint('capital_expenditures', { mode: 'number' }),
  freeCashFlow:        bigint('free_cash_flow', { mode: 'number' }),
  dividendsPaid:       bigint('dividends_paid', { mode: 'number' }),
  fetchedAt:           timestamp('fetched_at', { withTimezone: true }),
}, (t) => ({ pk: primaryKey({ columns: [t.ticker, t.periodEnd, t.periodType] }) }));

export const peerGroups = pgTable('peer_groups', {
  id:          serial('id').primaryKey(),
  gicsSector:  varchar('gics_sector', { length: 100 }).notNull(),
  sizeBucket:  varchar('size_bucket', { length: 10 }).notNull(), // large | mid | small | all
  label:       varchar('label', { length: 200 }),
  memberCount: integer('member_count'),
}, (t) => ({ uniq: unique().on(t.gicsSector, t.sizeBucket) }));

export const factorScores = pgTable('factor_scores', {
  ticker:       varchar('ticker', { length: 10 }).references(() => securities.ticker),
  computedDate: date('computed_date').notNull(),
  factor:       varchar('factor', { length: 50 }).notNull(),
  score:        doublePrecision('score'),        // 0–100 percentile within peer group
  completeness: doublePrecision('completeness'), // 0–1
  peerGroupId:  integer('peer_group_id').references(() => peerGroups.id),
  peerN:        integer('peer_n'),
  subScores:    jsonb('sub_scores'), // {metric_key: {raw_value, percentile, available}}
}, (t) => ({ pk: primaryKey({ columns: [t.ticker, t.computedDate, t.factor] }) }));
```

**Indexes:**
- `prices(ticker, date DESC)`
- `income_statements(ticker, period_type, period_end DESC)`
- `factor_scores(computed_date DESC, factor)`
- `factor_scores(ticker, factor, computed_date DESC)`
- `securities(gics_sector, size_bucket)` — peer group queries

---

## Peer Group Logic

File: `src/lib/factors/peers.ts`

Three size buckets only. No cascade fallback — if the exact (sector, size) bucket has fewer than
`MIN_PEER_GROUP_SIZE` members, drop to sector-only. Two levels, no more.

```typescript
export const SIZE_BUCKETS = {
  large: { min: 10_000_000_000, max: Infinity },
  mid:   { min: 2_000_000_000,  max: 10_000_000_000 },
  small: { min: 0,              max: 2_000_000_000 },
} as const;

export type SizeBucket = keyof typeof SIZE_BUCKETS;
export const MIN_PEER_GROUP_SIZE = 10;

export function resolvePeerPool(
  candidates: Pick<Security, 'ticker' | 'gicsSector' | 'sizeBucket'>[],
  sector: string,
  size: SizeBucket,
): { pool: string[]; usedSize: SizeBucket | 'all' } {
  const exact = candidates.filter(
    c => c.gicsSector === sector && c.sizeBucket === size
  );
  if (exact.length >= MIN_PEER_GROUP_SIZE) {
    return { pool: exact.map(c => c.ticker), usedSize: size };
  }
  // Fall back to sector-only — no intermediate expansion
  const sectorAll = candidates.filter(c => c.gicsSector === sector);
  return { pool: sectorAll.map(c => c.ticker), usedSize: 'all' };
}
```

The `usedSize` value is stored alongside scores so the UI can show users exactly which peer group
was applied.

---

## Factor Definitions Registry

File: `src/lib/factors/definitions.ts`

Sector-specific metric mapping is a meaningful differentiator and is kept. This file is the single
source of truth for factor composition. Changes are a version bump.

```typescript
export const FACTOR_VERSION = '1.0.0';

export const FACTOR_DEFINITIONS = {
  value: {
    label: 'Value',
    defaultMetrics: ['pe_ttm', 'ev_ebitda', 'p_fcf', 'p_b'],
    sectorOverrides: {
      '40': ['p_b', 'p_tbv', 'pe_ttm'],      // Financials: no EV/EBITDA, no P/FCF
      '60': ['p_b', 'pe_ttm', 'p_fcf'],       // Real Estate: EV/EBITDA less meaningful
    },
  },
  quality: {
    label: 'Quality',
    defaultMetrics: ['roic', 'gross_margin', 'operating_margin', 'revenue_stability'],
    sectorOverrides: {
      '40': ['roe', 'rote', 'net_profit_margin', 'revenue_stability'],
    },
  },
  growth: {
    label: 'Growth',
    defaultMetrics: ['revenue_growth_yoy', 'eps_growth_yoy', 'fcf_growth_yoy', 'revenue_cagr_3yr'],
    sectorOverrides: {},
  },
  momentum: {
    label: 'Momentum',
    // 4-signal weighted model — the only factor with non-equal metric weights.
    // All-or-nothing: null unless 253+ daily price points are available (a full
    // trailing 252-trading-day window). No partial computation.
    defaultMetrics: ['return_12_1', 'return_3_1', 'momentum_risk_adjusted', 'trend_consistency'],
    sectorOverrides: {},
    weights: { return_12_1: 0.40, return_3_1: 0.20, momentum_risk_adjusted: 0.20, trend_consistency: 0.20 },
  },
  financial_health: {
    label: 'Financial Health',
    defaultMetrics: ['net_debt_ebitda', 'interest_coverage', 'current_ratio'],
    sectorOverrides: {
      '40': [],                               // Banks: no standard FH metrics apply
      '60': ['net_debt_ebitda', 'interest_coverage'],
    },
  },
} as const;

export const METRIC_DEFINITIONS = {
  pe_ttm:                { label: 'P/E (TTM)',              betterIs: 'lower',  excludeIfNonPositive: ['net_income_ttm'] },
  ev_ebitda:             { label: 'EV/EBITDA',             betterIs: 'lower',  excludeIfNonPositive: ['ebitda_ttm'] },
  p_fcf:                 { label: 'P/FCF',                 betterIs: 'lower',  excludeIfNonPositive: ['fcf_ttm'] },
  p_b:                   { label: 'P/B',                   betterIs: 'lower',  excludeIfNonPositive: [] },
  p_tbv:                 { label: 'P/TBV',                 betterIs: 'lower',  excludeIfNonPositive: ['tangible_book_value'] },
  roic:                  { label: 'ROIC',                  betterIs: 'higher', excludeIfNonPositive: ['invested_capital'] },
  gross_margin:          { label: 'Gross Margin',          betterIs: 'higher', excludeIfNonPositive: ['revenue_ttm'] },
  operating_margin:      { label: 'Operating Margin',      betterIs: 'higher', excludeIfNonPositive: ['revenue_ttm'] },
  revenue_stability:     { label: 'Revenue Stability',     betterIs: 'higher', excludeIfNonPositive: [] },
  roe:                   { label: 'ROE',                   betterIs: 'higher', excludeIfNonPositive: ['total_equity'] },
  rote:                  { label: 'ROTE',                  betterIs: 'higher', excludeIfNonPositive: ['tangible_equity'] },
  net_profit_margin:     { label: 'Net Profit Margin',     betterIs: 'higher', excludeIfNonPositive: ['revenue_ttm'] },
  revenue_growth_yoy:    { label: 'Revenue Growth (YoY)',  betterIs: 'higher', excludeIfNonPositive: [] },
  eps_growth_yoy:        { label: 'EPS Growth (YoY)',      betterIs: 'higher', excludeIfNonPositive: [] },
  fcf_growth_yoy:        { label: 'FCF Growth (YoY)',      betterIs: 'higher', excludeIfNonPositive: [] },
  revenue_cagr_3yr:      { label: 'Revenue CAGR (3yr)',    betterIs: 'higher', excludeIfNonPositive: [] },
  return_12_1:            { label: '12-1 Mo Return',        betterIs: 'higher', excludeIfNonPositive: [] },
  return_3_1:              { label: '3-1 Mo Return',         betterIs: 'higher', excludeIfNonPositive: [] },
  momentum_risk_adjusted:  { label: 'Risk-Adj. Momentum',    betterIs: 'higher', excludeIfNonPositive: [] },
  trend_consistency:       { label: 'Trend Consistency',     betterIs: 'higher', excludeIfNonPositive: [] },
  net_debt_ebitda:       { label: 'Net Debt / EBITDA',     betterIs: 'lower',  excludeIfNonPositive: ['ebitda_ttm'] },
  interest_coverage:     { label: 'Interest Coverage',     betterIs: 'higher', excludeIfNonPositive: ['interest_expense_ttm'] },
  current_ratio:         { label: 'Current Ratio',         betterIs: 'higher', excludeIfNonPositive: ['current_liabilities'] },
} as const;

export type FactorKey = keyof typeof FACTOR_DEFINITIONS;
export type MetricKey = keyof typeof METRIC_DEFINITIONS;
```

---

## Market Data Architecture

Two distinct data flows, intentionally kept separate:

1. **Live, on request — Yahoo Finance, never persisted.** `src/lib/yahoo-finance.ts` is the
   single module allowed to call `yahoo-finance2`; nothing else imports it. Exposes
   `getHistoricalPrices(ticker)` (~5 years daily, ascending, plus a quote derived from the
   same request when possible) and `getQuote(ticker)` (fallback). Used directly by the stock
   detail page and the price-chart API route — no DB read, no caching beyond a short
   in-memory TTL (5 min history / 30 s quote) to absorb repeat requests within one warm
   instance.
2. **Computed once daily, DB-backed — `scripts/compute-scores.ts`.** The sole batch job.
   For every active ticker: fetch history from Yahoo Finance (8-way concurrency, 3 retries
   with exponential backoff on transient failures), compute raw metrics + factor scores,
   upsert into `factor_scores`, and upsert one row into `prices` for today (ticker, date,
   OHLCV) — a market-cap/screener snapshot, not a price history. A ticker whose fetch fails
   after retries is excluded from *all* of that day's writes (no row, never a null-valued
   row), so it simply keeps yesterday's values rather than being corrupted. Every upsert is
   keyed so re-running the whole script after a crash is always safe — there is no separate
   checkpoint/resume mechanism by design (see "What Is Explicitly Out of Scope," Redis/state
   layers).

This replaced an earlier Tiingo (historical backfill, rate-limited) + Finnhub (live quote)
two-provider design that required manual rate-limit state tracking and request-time merge
logic between DB-stored history and a live quote. Yahoo Finance has no documented hard rate
limit and needs no API key, which is what made collapsing to one provider and one daily batch
possible.

## Data Sources & Ingestion

| Data | Source | Rate |
|---|---|---|
| S&P 500 list | FMP `/v3/sp500_constituent` | 1 request, one-time |
| S&P 400 + S&P 600 lists | Static CSV (checked in — iShares MDY/SLY constituents) | 0 requests |
| Company profiles (GICS, shares) | FMP `/v3/profile/{ticker}` | 250/day → 6 days for 1,500, one-time |
| Quarterly financials (all history) | SEC EDGAR `/api/xbrl/companyfacts/{CIK}.json` | 10 req/sec, no daily limit |
| Live quote + historical prices | Yahoo Finance (`yahoo-finance2`) | No API key, no documented hard limit — see "Market Data Architecture" above |

### EDGAR XBRL Concept Mapping

SEC EDGAR XBRL concept names vary by company. Use a priority list per metric — take the first
concept found in the company's filing data.

File: `src/lib/ingestion/edgar-client.ts` — key constant:

```typescript
export const XBRL_CONCEPT_PRIORITIES: Record<string, string[]> = {
  revenue:            ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'SalesRevenueNet'],
  netIncome:          ['NetIncomeLoss', 'ProfitLoss'],
  grossProfit:        ['GrossProfit'],
  operatingIncome:    ['OperatingIncomeLoss'],
  interestExpense:    ['InterestExpense', 'InterestAndDebtExpense'],
  totalAssets:        ['Assets'],
  currentAssets:      ['AssetsCurrent'],
  cashAndEquivalents: ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsAndShortTermInvestments'],
  currentLiabilities: ['LiabilitiesCurrent'],
  totalDebt:          ['LongTermDebtAndCapitalLeaseObligations', 'DebtAndCapitalLeaseObligations'],
  totalEquity:        ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
  tangibleBookValue:  ['TangibleAssets'],
  goodwillAndIntangibles: ['GoodwillAndIntangibleAssetsNetOfGoodwillAndIntangibleAssets'],
  epsDiluted:         ['EarningsPerShareDiluted'],
  operatingCashFlow:  ['NetCashProvidedByUsedInOperatingActivities'],
  capitalExpenditures:['PaymentsToAcquirePropertyPlantAndEquipment'],
  depreciation:       ['DepreciationDepletionAndAmortization'],
  // freeCashFlow and ebitda are derived, not fetched directly
};
```

---

## Factor Computation Pipeline

### TTM Aggregation — `src/lib/factors/ttm.ts`

- **Flow items** (revenue, gross profit, EBITDA, net income, OCF, CapEx, FCF, interest expense):
  sum of most recent 4 quarterly values
- **Stock items** (assets, liabilities, equity, debt, cash): most recent quarterly value
- **EBITDA**: derive as `operating_income + depreciation` when absent from EDGAR
- **3-year CAGR**: requires 12+ quarters of history; null if unavailable

### Raw Metric Derivations — `src/lib/factors/raw-metrics.ts`

```
enterprise_value  = market_cap + total_debt - cash
invested_capital  = total_equity + total_debt - cash
roic              = net_income_ttm / invested_capital      (null if invested_capital ≤ 0)
revenue_stability = 1 - cv(quarterly YoY revenue growth)  (cv = stdev / |mean|)
net_debt_ebitda   = (total_debt - cash) / ebitda_ttm      (null if ebitda ≤ 0)
```

**Momentum (4-signal weighted model)** — all-or-nothing: every signal is null unless 253+
daily price points are available (a full trailing 252-trading-day window). No partial windows.

```
return_12_1             = price[T-21d] / price[T-252d] - 1                         (weight 0.40)
return_3_1              = price[T-21d] / price[T-63d] - 1                          (weight 0.20)
momentum_risk_adjusted  = return_12_1 / stdev(daily returns, trailing 252d)        (weight 0.20)
trend_consistency       = count(daily return > 0, trailing 252d) / 252             (weight 0.20)
```

`safeDivide(n, d, opts)` returns null when d is null, zero, or negative (when `requirePositive` set).

### Percentile Normalization — `src/lib/factors/normalize.ts`

Within each peer pool, for each sub-metric:
1. Collect non-null valid values
2. Rank ascending; assign `(rank / (n-1)) * 100`
3. Invert for `betterIs: 'lower'` metrics: `100 - percentile`
4. Null/invalid values → `{ percentile: null, available: false }`
5. Pool size ≤ 1: assign 50 to all; surface in UI

### Factor Score Aggregation — `src/lib/factors/scores.ts`

```
score        = weighted mean of available sub-metric percentiles
               (per-metric weight from FACTOR_DEFINITIONS[factor].weights; missing
               entries default to 1 — i.e. an unweighted factor reduces to a plain
               mean. Only `momentum` currently sets non-default weights.)
completeness = available_sub_metrics / defined_sub_metrics_for_this_sector
```

No minimum completeness floor — the value is surfaced directly in the UI.

### Daily Batch — `scripts/compute-scores.ts`

```
1. Sync sharesOutstanding from EDGAR quarterly filings (one SQL UPDATE)
2. Load all active securities
3. Fetch price history from Yahoo Finance for the whole universe (8-way
   concurrency, 3 retries with backoff on transient failures)
4. Reassign size buckets from latest Yahoo price × sharesOutstanding
5. Compute TTM metrics for all tickers (DB-batched fundamentals, 100 at a time)
6. For each (sector, size) combination:
   a. Resolve peer pool (exact match → sector-only fallback)
   b. For each factor, apply sector overrides + weights, compute percentiles, aggregate
   c. Upsert into factor_scores with today's date
7. Upsert today's price snapshot (one row per successful ticker) into `prices`
7b. Retention: delete `factor_scores` / `prices` rows older than 7 days, always keeping each
   ticker's newest row (`src/lib/db/retention.ts`). Readers only use the latest snapshot;
   unbounded daily history is what pushed the DB past the Supabase Free quota.
8. Log: processed/succeeded/failed counts, elapsed time, completion timestamp,
   peer groups used, missing data rate by sector

A ticker whose Yahoo fetch fails (after retries) is excluded from steps 6–7 entirely for
that day — no factor_scores row, no price snapshot row — so it keeps its last successful
day's values rather than being overwritten with nulls.
```

### Weekly Fundamentals Refresh — `scripts/refresh-fundamentals.ts`

Runs Saturdays via `.github/workflows/refresh-fundamentals.yml` (also manual dispatch, which
defaults to a dry run). It shares the `compute-scores` concurrency group, so it never writes
while scoring runs. It does not recompute scores; the next daily run reads the new rows.

```
1. Scan every EDGAR daily master index published since fundamentals_refresh_state's cursor;
   record 10-K/10-Q filings (incl. /A amendments) from active universe CIKs in
   fundamentals_filings as 'pending'. Each date's rows + the cursor commit in one
   transaction, so a skipped week or a crash resumes from the last complete date.
2. For each pending filing: fetch Company Facts. If its accession is there, re-run the
   shared importer (src/lib/ingestion/fundamentals-import.ts — same code as
   seed-fundamentals.ts) for every ticker on that CIK → 'imported'. If not yet there
   (Company Facts lags — months for some filers), stay 'pending'; 'expired' after 180 days
   for an original 10-K/10-Q, 30 days for an amendment. Fetch/write errors count an
   attempt → 'failed' after 5; rerun with --retry-failed.
```

Flags: `--dry-run` (read-only session, writes nothing), `--since=YYYY-MM-DD` (rescan),
`--retry-failed`. Needs `DATABASE_URL` and `EDGAR_USER_AGENT` (both as Actions secrets).

---

## Rule-Based Valuation Narrative

File: `src/lib/factors/narrative.ts`

Auto-generate human-readable explanation from factor scores and sub-scores. No LLM — deterministic
template logic only.

Example output:
> "AAPL scores 32/100 on Value, placing it in the bottom third of Large-Cap Technology peers.
> The primary driver is its P/E of 28.4x against a peer median of 21.2x. EV/EBITDA of 21.1x
> also trails the peer group (median 15.8x). P/B and P/FCF are above average."

Logic:
- Compare each sub-metric's percentile to thresholds (< 33 = below average, > 66 = above average)
- Identify the highest-weight contributors (top 2 sub-metrics by deviation from 50)
- Compose a 2–3 sentence description per factor

---

## API Routes

`GET /api/equities/search?q={query}` — autocomplete by ticker or name

`GET /api/equities/[ticker]`
- Returns: company profile + factor scores (latest) + sub-score breakdown + narrative text
- Composite score: equal-weighted by default; caller can pass `weights` JSON param

`GET /api/screener?sector=&size=&min_value=&max_quality=&sort=&page=`
- Returns: paginated list with current factor scores

`GET /api/peer-groups` — all groups with member counts

---

## Frontend Priorities (MVP)

### Page 1: Search / Landing (`/`)
- Prominent search bar (ticker or company name)
- Autocomplete from `securities` table
- Quick links to recently viewed or top-scoring companies (future)

### Page 2: Stock Detail (`/equity/[ticker]`)
- Company header: name, ticker, sector, size bucket, peer group label
- **Radar chart**: five axes, one per factor — the primary visual
- **Factor score bars**: each factor with score (0–100), completeness indicator, and peer group label
- **Sub-metric breakdown**: expandable table per factor showing raw value, peer median, percentile
- **Valuation narrative**: 2–3 sentences auto-generated per factor from `narrative.ts`
- Peer group disclosure: "Compared against N Large-Cap Technology companies"

### Page 3: Peer Comparison (`/compare?tickers=AAPL,MSFT,GOOG`)
- Side-by-side factor score grid for 2–4 companies
- Overlaid radar chart (multiple companies on one chart)
- Sub-metric comparison table: each row is a metric, each column is a company

### Key UI Rules
- Scores always shown with peer group context (never as standalone numbers)
- Completeness < 0.5 triggers a data quality warning on that factor card
- Factor scores are ordinal indicators, not precision measurements — visual design should reflect this
  (use bands / color ranges, not decimal precision)

---

## Implementation Phases

UI is built first against mock data. The data shape of mock responses must match the real API
contract exactly, so wiring in real data in Phase 4 is a drop-in replacement with no UI changes.

### Phase 1 — Project Setup (UI only)
1. `npx create-next-app@latest . --typescript --tailwind --app`
2. Install: `shadcn/ui`, `recharts`, `tsx`
3. No database, no ORM, no API keys yet
4. Create `src/lib/mock-data.ts` with typed mock responses matching the final API shape

### Phase 2 — UI with Mock Data
Build all four views to completion. Do not proceed to Phase 3 until the UX is done and reviewed.

5. **Landing page** (`/`): search bar with autocomplete against mock securities list, results grid
6. **Stock detail page** (`/equity/[ticker]`):
   - Company header (name, ticker, sector, peer group label)
   - Radar chart across five factors
   - Factor score bars with completeness indicators
   - Expandable sub-metric breakdown table (raw value, peer median, percentile)
   - Valuation narrative text (rendered from mock narrative strings)
7. **Peer comparison page** (`/compare?tickers=...`):
   - Overlaid radar chart for 2–4 companies
   - Side-by-side factor score grid
   - Sub-metric comparison table (rows = metrics, columns = companies)
8. Polish: loading states, empty states, data quality warnings (completeness < 0.5),
   peer group disclosure ("Compared against N Large-Cap Technology companies")

### Phase 3 — Database + Ingestion
Only begin after Phase 2 UI is complete and reviewed.

9. Install: `drizzle-orm`, `drizzle-kit`, `postgres`
10. Write schema (`src/lib/db/schema.ts`) + run initial migration against Supabase
11. `fmp-client.ts`: profile + GICS classification only (one-time, at universe seed)
12. `edgar-client.ts`: XBRL company facts parser with concept priority mapping
13. `seed-universe.ts`: S&P 500 from FMP + S&P 400/600 from static CSVs
14. `seed-fundamentals.ts`: EDGAR → income, balance sheet, cash flow tables
15. `yahoo-finance.ts`: single Yahoo Finance interface — `getHistoricalPrices()` +
    `getQuote()`, no API key, no seeding/backfill step needed (superseded an earlier
    Tiingo-historical + Finnhub-live two-provider design — see "Market Data Architecture")

### Phase 4 — Factor Engine + API
16. `definitions.ts`, `ttm.ts`, `raw-metrics.ts`, `peers.ts`, `normalize.ts`, `scores.ts`, `narrative.ts`
17. Run `compute-scores.ts`, inspect in Supabase dashboard; spot-check AAPL, JPM, MSFT
18. Implement API routes: search, equity detail, screener, peer-groups
19. Replace mock data imports in UI with real API calls — no UI changes should be needed

### Phase 5 — Daily Automation
20. `compute-scores.ts` runs on a schedule via **GitHub Actions**
    (`.github/workflows/compute-scores.yml`), not Vercel Cron — Vercel only runs code on
    HTTP requests, not standalone scripts, and the batch's ~40–80s runtime over the full
    universe doesn't comfortably fit a typical serverless function's duration limit. The
    workflow checks out the repo and runs `npx tsx scripts/compute-scores.ts` against
    production via a `DATABASE_URL` repository secret. Default schedule: 21:30 UTC daily;
    also triggerable on demand from the Actions tab.
    **`DATABASE_URL` must be the Supabase transaction-pooler URL (port 6543), not the
    direct connection (5432)** — this project's direct-connection hostname is IPv6-only,
    which GitHub Actions runners (and most serverless platforms, including Vercel) can't
    reach, failing with `ENETUNREACH`. Confirmed by hitting this exact failure and fixing
    it by switching the secret to the pooler URL. The direct connection remains fine for
    local dev.

---

## Verification Checklist

| Check | Expected result |
|---|---|
| `SELECT COUNT(*) FROM securities WHERE is_active` | ~1,500 |
| `SELECT gics_sector, COUNT(*) FROM securities GROUP BY 1` | 11 sectors |
| AAPL factor scores | Value: low (< 40), Quality: high (> 65) |
| JPM financial_health completeness | 0.0 (no standard FH metrics for banks) |
| JPM financial_health score | null or shown as "insufficient data" |
| Any sector with thin peer group | `peer_n` in factor_scores shows sector-all fallback was used |
| Score symmetry | Mean score across each peer group ≈ 50 (percentile rank property) |
| Narrative output for AAPL value | Mentions P/E and EV/EBITDA as primary drivers with specific values |
| Momentum completeness values | Only ever 0 or 1, never partial (0.25/0.5/0.75) — all-or-nothing gate |
| Recent-IPO ticker (< 253 trading days) momentum | null score, completeness 0 — not partially computed |

---

## Design Context

Two root files define the design system. **Read both before building or changing any UI.** They are
established and reviewed; treat them as the source of truth for look, feel, and strategic intent.

- **`PRODUCT.md`** — strategic layer. Register: **product**. Personality: **credible, approachable,
  fast**. Anti-references: generic SaaS template, crypto/neon hype. Five principles: comparison-not-
  prediction, credible-by-transparency, fast-to-first-understanding, honest-precision, respect-the-
  domain-and-reader. Accessibility target: **WCAG 2.1 AA**.
- **`DESIGN.md`** — visual layer (Stitch format, currently a `<!-- SEED -->`; re-run
  `/impeccable document` after first UI to capture real tokens). North Star: *"The Daylight
  Instrument"* — pure-white surface, single **indigo** accent (hue ~230), near-monochrome UI with
  saturated color reserved for data viz. **Five fixed factor hues:** Value=teal, Quality=blue,
  Growth=green, Momentum=amber, Financial Health=violet — always paired with label + value, color-
  blind-checked. Single sans, hierarchy by weight, **tabular numerals** for all figures. Flat at
  rest; responsive motion with reduced-motion fallbacks.

Design work uses the **impeccable** skill (`/impeccable craft|shape|critique|audit|polish ...`).
The radar chart is the centerpiece component; the factor color language is learned once and read
everywhere.
