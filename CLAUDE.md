# Prolepsy — Equity Research Screener: Implementation Plan

## Context

Building a cross-sectional equity research tool for US equities (S&P 1500 universe). The system
scores companies across five factor dimensions (Value, Quality, Growth, Momentum, Financial Health)
using peer-relative percentile rankings within (GICS sector × market cap tier) buckets. Scores are
descriptive comparisons, not return predictions.

This plan covers Phase 1: project setup, database schema, data ingestion, peer group logic, and
factor computation pipeline. Frontend is deferred.

---

## Tech Stack

| Layer | Choice | Rationale |
|---|---|---|
| Framework | Next.js 14 (App Router) | Specified by user |
| Language | TypeScript throughout | Unified codebase, shared types |
| Database | Supabase (managed Postgres) | User preference; management UI useful for data inspection |
| ORM | Drizzle ORM | Better raw SQL ergonomics than Prisma; needed for cross-sectional percentile queries |
| Script runner | `tsx` | Run TypeScript scripts without a build step |
| Styling | Tailwind CSS | Standard for Next.js |

**FMP API constraint:** Free tier = 250 requests/day. Fundamentals ingestion routes around this by
using SEC EDGAR as the primary source (no daily limit). FMP handles profiles, GICS classification,
and batch daily quotes.

---

## Directory Structure

```
prolepsy/
├── src/
│   ├── app/
│   │   └── api/
│   │       ├── equities/[ticker]/route.ts
│   │       ├── screener/route.ts
│   │       └── peer-groups/route.ts
│   ├── lib/
│   │   ├── db/
│   │   │   ├── client.ts          # Drizzle client (Supabase Postgres URL)
│   │   │   └── schema.ts          # All table definitions
│   │   ├── factors/
│   │   │   ├── definitions.ts     # Versioned metric registry
│   │   │   ├── ttm.ts             # TTM aggregation from quarterly data
│   │   │   ├── raw-metrics.ts     # Raw metric computation per company
│   │   │   ├── peers.ts           # Peer group resolution
│   │   │   ├── normalize.ts       # Percentile computation within peer groups
│   │   │   └── scores.ts          # Factor score aggregation + completeness
│   │   └── ingestion/
│   │       ├── fmp-client.ts      # FMP API wrapper
│   │       ├── edgar-client.ts    # SEC EDGAR XBRL API wrapper
│   │       └── universe.ts        # Universe list helpers
│   └── types/
│       └── index.ts               # Shared TypeScript types
├── scripts/
│   ├── seed-universe.ts           # One-time: populate securities table
│   ├── seed-fundamentals.ts       # One-time: backfill financial statements from EDGAR
│   ├── seed-prices.ts             # One-time: backfill 2yr price history from FMP
│   ├── refresh-prices.ts          # Daily: update prices + market cap tiers
│   ├── refresh-fundamentals.ts    # Periodic: pull new quarterly filings from EDGAR
│   └── compute-scores.ts          # Daily: compute and store factor scores
├── migrations/                    # Drizzle migration files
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
  marketCapTier:     varchar('market_cap_tier', { length: 10 }), // mega|large|mid|small|micro
  sharesOutstanding: bigint('shares_outstanding', { mode: 'number' }),
  cik:               varchar('cik', { length: 20 }),  // SEC CIK for EDGAR lookups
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
  periodType:      varchar('period_type', { length: 10 }).notNull(),  // quarterly | annual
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
  ticker:                varchar('ticker', { length: 10 }).references(() => securities.ticker),
  periodEnd:             date('period_end').notNull(),
  periodType:            varchar('period_type', { length: 10 }).notNull(),
  totalAssets:           bigint('total_assets', { mode: 'number' }),
  currentAssets:         bigint('current_assets', { mode: 'number' }),
  cashAndEquivalents:    bigint('cash_and_equivalents', { mode: 'number' }),
  totalLiabilities:      bigint('total_liabilities', { mode: 'number' }),
  currentLiabilities:    bigint('current_liabilities', { mode: 'number' }),
  totalDebt:             bigint('total_debt', { mode: 'number' }),
  longTermDebt:          bigint('long_term_debt', { mode: 'number' }),
  totalEquity:           bigint('total_equity', { mode: 'number' }),
  bookValuePerShare:     doublePrecision('book_value_per_share'),
  tangibleBookValue:     bigint('tangible_book_value', { mode: 'number' }),
  goodwillAndIntangibles:bigint('goodwill_and_intangibles', { mode: 'number' }),
  fetchedAt:             timestamp('fetched_at', { withTimezone: true }),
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
  id:            serial('id').primaryKey(),
  gicsSector:    varchar('gics_sector', { length: 100 }).notNull(),
  marketCapTier: varchar('market_cap_tier', { length: 10 }).notNull(),
  label:         varchar('label', { length: 200 }),
  memberCount:   integer('member_count'),
}, (t) => ({ uniq: unique().on(t.gicsSector, t.marketCapTier) }));

export const factorScores = pgTable('factor_scores', {
  ticker:       varchar('ticker', { length: 10 }).references(() => securities.ticker),
  computedDate: date('computed_date').notNull(),
  // factor: 'value' | 'quality' | 'growth' | 'momentum' | 'financial_health'
  factor:       varchar('factor', { length: 50 }).notNull(),
  score:        doublePrecision('score'),        // 0-100 percentile within peer group
  completeness: doublePrecision('completeness'), // 0-1 fraction of sub-metrics available
  peerGroupId:  integer('peer_group_id').references(() => peerGroups.id),
  peerN:        integer('peer_n'),
  // {metric_key: {raw_value, percentile, available: bool}}
  subScores:    jsonb('sub_scores'),
}, (t) => ({ pk: primaryKey({ columns: [t.ticker, t.computedDate, t.factor] }) }));
```

**Indexes to add in migration:**
- `prices(ticker, date DESC)` — momentum queries scan recent dates
- `income_statements(ticker, period_type, period_end DESC)` — TTM lookups
- `factor_scores(computed_date DESC, factor)` — screener queries scan latest scores
- `factor_scores(ticker, factor, computed_date DESC)` — history queries

---

## Factor Definitions Registry

File: `src/lib/factors/definitions.ts`

This file is the single source of truth for what each factor measures. Treat changes as a version bump.

```typescript
export const FACTOR_VERSION = '1.0.0';

export const CAP_TIERS = {
  mega:  { min: 200_000_000_000, max: Infinity },
  large: { min: 10_000_000_000,  max: 200_000_000_000 },
  mid:   { min: 2_000_000_000,   max: 10_000_000_000 },
  small: { min: 300_000_000,     max: 2_000_000_000 },
  micro: { min: 0,               max: 300_000_000 },
} as const;

export const MIN_PEER_GROUP_SIZE = 10;

// GICS sector code '40' = Financials, '60' = Real Estate
export const FACTOR_DEFINITIONS = {
  value: {
    label: 'Value',
    defaultMetrics: ['pe_ttm', 'ev_ebitda', 'p_fcf', 'p_b'],
    sectorOverrides: {
      '40': ['p_b', 'p_tbv', 'pe_ttm'],           // Banks: no EV/EBITDA, no P/FCF
      '60': ['p_b', 'pe_ttm', 'p_fcf'],            // REITs: EV/EBITDA less meaningful
    },
  },
  quality: {
    label: 'Quality',
    defaultMetrics: ['roic', 'gross_margin', 'operating_margin', 'revenue_stability'],
    sectorOverrides: {
      '40': ['roe', 'rote', 'net_profit_margin', 'revenue_stability'], // Banks: replace ROIC/margins
    },
  },
  growth: {
    label: 'Growth',
    defaultMetrics: ['revenue_growth_yoy', 'eps_growth_yoy', 'fcf_growth_yoy', 'revenue_cagr_3yr'],
    sectorOverrides: {},
  },
  momentum: {
    label: 'Momentum',
    defaultMetrics: ['return_12_1', 'return_1m', 'return_12_1_vs_sector'],
    sectorOverrides: {},
  },
  financial_health: {
    label: 'Financial Health',
    defaultMetrics: ['net_debt_ebitda', 'interest_coverage', 'current_ratio'],
    sectorOverrides: {
      '40': [],  // No standard FH metrics apply to banks; completeness will be 0
      '60': ['net_debt_ebitda', 'interest_coverage'], // REITs: skip current_ratio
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
  return_12_1:           { label: '12-1 Mo Return',        betterIs: 'higher', excludeIfNonPositive: [] },
  return_1m:             { label: '1-Month Return',        betterIs: 'higher', excludeIfNonPositive: [] },
  return_12_1_vs_sector: { label: 'Sector-Relative Mo.',   betterIs: 'higher', excludeIfNonPositive: [] },
  net_debt_ebitda:       { label: 'Net Debt / EBITDA',     betterIs: 'lower',  excludeIfNonPositive: ['ebitda_ttm'] },
  interest_coverage:     { label: 'Interest Coverage',     betterIs: 'higher', excludeIfNonPositive: ['interest_expense_ttm'] },
  current_ratio:         { label: 'Current Ratio',         betterIs: 'higher', excludeIfNonPositive: ['current_liabilities'] },
} as const;

export type FactorKey = keyof typeof FACTOR_DEFINITIONS;
export type MetricKey = keyof typeof METRIC_DEFINITIONS;
```

---

## Data Sources & Ingestion

### Source Strategy (FMP free tier = 250 req/day constraint)

| Data | Source | Rate |
|---|---|---|
| S&P 500 universe list | FMP `/v3/sp500_constituent` | 1 request |
| S&P 400 + S&P 600 lists | Static CSV (iShares MDY/SLY constituents, checked in) | 0 requests |
| Company profiles (GICS, shares) | FMP `/v3/profile/{ticker}` | 250 tickers/day → 6 days for 1,500 |
| Quarterly financials (all history) | SEC EDGAR `/api/xbrl/companyfacts/{CIK}.json` | 10 req/sec, no daily limit |
| Historical prices (2yr seed) | FMP `/v3/historical-price-full/{ticker}` | 250 tickers/day → 6 days |
| Daily price update | FMP `/v3/quotes/{comma-separated}` (batch) | 3–5 requests for all 1,500 |

The initial seed takes ~6–8 days to complete with the free tier. This is acceptable for a one-time
operation. Ongoing daily updates work within the 250 req/day budget.

### EDGAR XBRL Mapping

SEC EDGAR returns data keyed by US-GAAP concept name, which varies by company. Map with a priority
list per raw metric. Use the first concept found in the company's filing data.

File: `src/lib/ingestion/edgar-client.ts`

```typescript
export const XBRL_CONCEPT_PRIORITIES: Record<string, string[]> = {
  revenue: [
    'Revenues',
    'RevenueFromContractWithCustomerExcludingAssessedTax',
    'SalesRevenueNet',
    'RevenueFromContractWithCustomerIncludingAssessedTax',
  ],
  netIncome: [
    'NetIncomeLoss',
    'ProfitLoss',
    'NetIncomeLossAvailableToCommonStockholdersBasic',
  ],
  grossProfit: ['GrossProfit'],
  operatingIncome: ['OperatingIncomeLoss'],
  ebitda: ['EarningsBeforeInterestTaxesDepreciationAndAmortization'], // often absent; derive instead
  interestExpense: ['InterestExpense', 'InterestAndDebtExpense'],
  totalAssets: ['Assets'],
  currentAssets: ['AssetsCurrent'],
  cashAndEquivalents: ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsAndShortTermInvestments'],
  currentLiabilities: ['LiabilitiesCurrent'],
  totalDebt: ['LongTermDebtAndCapitalLeaseObligations', 'DebtAndCapitalLeaseObligations'],
  totalEquity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
  bookValuePerShare: ['BookValuePerShare'],
  tangibleBookValue: ['TangibleAssets'], // derive as totalAssets - goodwillAndIntangibles if absent
  goodwillAndIntangibles: ['GoodwillAndIntangibleAssetsNetOfGoodwillAndIntangibleAssets', 'IntangibleAssetsNetExcludingGoodwill'],
  epsDiluted: ['EarningsPerShareDiluted'],
  operatingCashFlow: ['NetCashProvidedByUsedInOperatingActivities'],
  capitalExpenditures: ['PaymentsToAcquirePropertyPlantAndEquipment'],
  freeCashFlow: [], // derive: operatingCashFlow - capitalExpenditures
};
// EBITDA: derive as operatingIncome + D&A when EBITDA concept is absent
// D&A concept: 'DepreciationDepletionAndAmortization'
```

---

## Peer Group Logic

File: `src/lib/factors/peers.ts`

```typescript
// Resolution order (cascade until MIN_PEER_GROUP_SIZE is met):
// 1. Exact: (sector, tier)
// 2. Expand: (sector, [tier-1, tier, tier+1])
// 3. Sector-only: (sector, all tiers)
//
// Always record the actual peer_n and which resolution level was used in factor_scores.
// The peer group used is the SAME for all companies in a given (sector, tier) pair.
// That is: if small-cap Energy has 8 companies, they are all evaluated within small+mid Energy.
//
// The peer_group_id written to factor_scores reflects the base (sector, tier) pair,
// even when the actual computation pool was expanded. peer_n captures the true count used.

const TIER_ORDER: CapTier[] = ['mega', 'large', 'mid', 'small', 'micro'];

export function resolvePeerPool(
  candidates: Pick<Security, 'ticker' | 'gicsSector' | 'marketCapTier'>[],
  sector: string,
  tier: CapTier,
): { pool: string[]; expandedTiers: CapTier[] } {
  const exact = candidates.filter(c => c.gicsSector === sector && c.marketCapTier === tier);
  if (exact.length >= MIN_PEER_GROUP_SIZE) {
    return { pool: exact.map(c => c.ticker), expandedTiers: [tier] };
  }

  const tierIdx = TIER_ORDER.indexOf(tier);
  const adjacent = TIER_ORDER.filter((_, i) => Math.abs(i - tierIdx) <= 1);
  const expanded = candidates.filter(c => c.gicsSector === sector && adjacent.includes(c.marketCapTier));
  if (expanded.length >= MIN_PEER_GROUP_SIZE) {
    return { pool: expanded.map(c => c.ticker), expandedTiers: adjacent };
  }

  const sectorOnly = candidates.filter(c => c.gicsSector === sector);
  return { pool: sectorOnly.map(c => c.ticker), expandedTiers: TIER_ORDER };
}
```

---

## Factor Computation Pipeline

### TTM Aggregation — `src/lib/factors/ttm.ts`

- **Flow items** (revenue, gross profit, operating income, EBITDA, net income, interest expense,
  OCF, CapEx, FCF): sum of most recent 4 quarterly values  
- **Stock items** (assets, liabilities, equity, debt, cash): most recent quarterly value  
- **EPS**: sum of most recent 4 quarterly diluted EPS values  
- **EBITDA**: derive as `operating_income + D&A` when the EBITDA concept is absent from EDGAR data  
- **3-year CAGR**: requires 8+ quarters of history; mark as unavailable if <8 quarters exist

### Raw Metric Computation — `src/lib/factors/raw-metrics.ts`

Key derived values:
```
enterprise_value = market_cap + total_debt - cash_and_equivalents
invested_capital  = total_equity + total_debt - cash_and_equivalents
roic              = net_income_ttm / invested_capital          (if invested_capital > 0)
revenue_stability = 1 - stdev(4 quarterly YoY growth rates) / mean(...)
p_b               = market_cap / (book_value_per_share × shares_outstanding)
net_debt_ebitda   = (total_debt - cash) / ebitda_ttm           (if ebitda > 0)
return_12_1       = (price[T-1mo] / price[T-12mo]) - 1
return_1m         = (price[T] / price[T-1mo]) - 1
```

`safeDivide(numerator, denominator, opts)` — returns null when denominator is null, zero,
or (when `requirePositive` is set) negative.

### Percentile Normalization — `src/lib/factors/normalize.ts`

For each sub-metric within a peer pool:
1. Collect all non-null, valid raw values and their tickers
2. Sort ascending
3. Assign percentile: `rank / (n - 1) * 100` (0 = worst, 100 = best)
4. For `betterIs: 'lower'` metrics: invert as `100 - percentile`
5. Companies with null/invalid values for a metric get `percentile: null, available: false`

When pool size ≤ 1: set all percentiles to 50 (no ranking possible — surface this in the UI).

### Factor Score Aggregation — `src/lib/factors/scores.ts`

```
score        = mean of percentiles for available sub-metrics only
completeness = count(available sub-metrics) / count(defined sub-metrics for this sector)
```

No minimum completeness threshold at this stage — the UI surfaces the completeness value directly.

### Batch Computation Order — `scripts/compute-scores.ts`

```
1. Load all active securities (ticker, gicsSector, gicsSectorCode, marketCapTier, sharesOutstanding)
2. For each ticker: fetch latest price, compute market_cap, reassign market_cap_tier if changed
3. Compute raw TTM metrics for all tickers (parallelized in batches of 50)
4. Compute sector-median momentum (needed for return_12_1_vs_sector)
5. For each (sector, tier) combination:
   a. Resolve peer pool (with fallback expansion)
   b. For each factor:
      - Apply sector overrides to get metric list
      - Gather raw values for all pool members
      - Normalize: fill percentiles
      - Aggregate to score + completeness
      - Upsert into factor_scores with today's date
6. Log: companies processed, peer groups used, missing data rate by sector
```

---

## API Routes (Sketch)

`GET /api/equities/[ticker]`
- Returns: `{ security, factorScores: { [factor]: { score, completeness, subScores, peerGroup } } }`
- Factor scores from latest `computed_date` in `factor_scores`
- Composite score computed at query time using caller-supplied weights (default: equal weights)

`GET /api/screener`
- Query params: `sector`, `cap_tier`, `min_{factor}`, `max_{factor}`, `weights` (JSON), `sort`, `page`
- Returns: paginated list of companies with their factor scores for the current date

`GET /api/peer-groups`
- Returns: all peer groups with member count and sample tickers

---

## Implementation Phases

### Phase 1 — Project Setup (Day 1)
1. `npx create-next-app@latest prolepsy --typescript --tailwind --app`
2. Install: `drizzle-orm`, `drizzle-kit`, `postgres`, `@types/node`
3. Configure Drizzle with Supabase Postgres URL (`drizzle.config.ts`)
4. Write schema (`src/lib/db/schema.ts`) and run first migration
5. Set up `.env.local` with `DATABASE_URL`, `FMP_API_KEY`, `NEXT_PUBLIC_SUPABASE_URL`

### Phase 2 — Ingestion (Days 2–8, spread over free tier limit)
6. Write `src/lib/ingestion/fmp-client.ts` (profile + historical price + batch quote endpoints)
7. Write `src/lib/ingestion/edgar-client.ts` (company facts XBRL parser with concept mapping)
8. Run `scripts/seed-universe.ts` — populate `securities` from FMP S&P 500 endpoint + static S&P 400/600 CSVs
9. Run `scripts/seed-fundamentals.ts` — populate financial statements from EDGAR (~1,500 companies, no rate limit)
10. Run `scripts/seed-prices.ts` — 250 tickers/day from FMP over 6 days

### Phase 3 — Factor Engine (Days 9–12)
11. Write `src/lib/factors/definitions.ts` (the registry above)
12. Write `src/lib/factors/ttm.ts`
13. Write `src/lib/factors/raw-metrics.ts`
14. Write `src/lib/factors/peers.ts`
15. Write `src/lib/factors/normalize.ts`
16. Write `src/lib/factors/scores.ts`
17. Run `scripts/compute-scores.ts` for the first time; inspect results

### Phase 4 — API Layer (Days 13–14)
18. Implement the three API routes above
19. Test with curl / REST client

### Phase 5 — Daily Automation
20. Add cron setup: daily `refresh-prices.ts` after market close, then `compute-scores.ts`
    (Vercel Cron Job if hosted on Vercel; system cron + `tsx` if self-hosted)

---

## Verification

After Phase 3, validate before building any UI:

| Check | Method |
|---|---|
| Universe completeness | `SELECT COUNT(*) FROM securities WHERE is_active = true` → expect ~1,500 |
| GICS coverage | `SELECT gics_sector, COUNT(*) FROM securities GROUP BY 1` → 11 sectors present |
| Financials coverage | `SELECT ticker FROM securities s LEFT JOIN income_statements i USING(ticker) WHERE i.ticker IS NULL` → near zero |
| Peer group sizes | `SELECT gics_sector, market_cap_tier, COUNT(*) FROM securities GROUP BY 1,2 ORDER BY 3` → confirm any peer groups below MIN_PEER_GROUP_SIZE will expand |
| Factor scores spot check | Query AAPL: value score should be low (expensive), quality score should be high (high ROIC, margins) |
| Financial sector completeness | Query JPM financial_health score: completeness should be 0.0 and surfaced as such |
| Peer group fallback | Find a small-cap sector with <10 companies; confirm `peer_n` in factor_scores reflects the expanded pool |
| Revenue stability | Query MSFT revenue_stability sub-score: should be high (consistent growth) |
| Score symmetry | For each peer group × factor: mean of scores across peers ≈ 50 (by definition of percentile ranks) |
