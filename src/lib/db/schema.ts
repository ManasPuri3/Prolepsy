import {
  pgTable,
  varchar,
  smallint,
  integer,
  bigint,
  boolean,
  doublePrecision,
  date,
  timestamp,
  jsonb,
  primaryKey,
  index,
  text,
} from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// securities
// One row per tracked ticker. GICS sector and code come from iShares CSV at
// universe seed time. sizeBucket and sharesOutstanding are updated daily by
// refresh-prices.ts from FMP batch quotes. CIK is populated by
// seed-fundamentals.ts from SEC EDGAR data.
// ---------------------------------------------------------------------------
export const securities = pgTable(
  "securities",
  {
    ticker: varchar("ticker", { length: 10 }).primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    exchange: varchar("exchange", { length: 50 }),
    gicsSector: varchar("gics_sector", { length: 100 }),
    gicsSectorCode: smallint("gics_sector_code"),
    gicsIndustryGroup: varchar("gics_industry_group", { length: 100 }),
    gicsIndustry: varchar("gics_industry", { length: 100 }),
    gicsSubIndustry: varchar("gics_sub_industry", { length: 100 }),
    // 'large' | 'mid' | 'small' — set by refresh-prices.ts from FMP quote.marketCap
    sizeBucket: varchar("size_bucket", { length: 10 }),
    // Basic shares outstanding — updated daily by refresh-prices.ts from FMP quote
    sharesOutstanding: bigint("shares_outstanding", { mode: "number" }),
    // SEC CIK for EDGAR XBRL lookups (zero-padded to 10 digits in API paths)
    cik: varchar("cik", { length: 20 }),
    isActive: boolean("is_active").default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdateFn(() => new Date()),
  },
  (t) => [
    // Peer group resolution: enumerate members for a given (sector, size) pair.
    index("sec_sector_size_idx").on(t.gicsSector, t.sizeBucket),
  ]
);

// ---------------------------------------------------------------------------
// prices
// One row per ticker per day — a daily market-cap/screener snapshot written by
// scripts/compute-scores.ts from Yahoo Finance, not a full price history table.
// Live quotes and chart history are fetched from Yahoo Finance on demand
// (src/lib/yahoo-finance.ts) and never stored here. adjClose mirrors close
// (already split/dividend-adjusted at the source) and is kept for schema
// compatibility with older rows seeded before this table's role changed.
// ---------------------------------------------------------------------------
export const prices = pgTable(
  "prices",
  {
    ticker: varchar("ticker", { length: 10 })
      .notNull()
      .references(() => securities.ticker),
    date: date("date").notNull(),
    open: doublePrecision("open"),
    high: doublePrecision("high"),
    low: doublePrecision("low"),
    close: doublePrecision("close"),
    adjClose: doublePrecision("adj_close"),
    volume: bigint("volume", { mode: "number" }),
  },
  (t) => [
    primaryKey({ columns: [t.ticker, t.date] }),
    // Supports the equality-on-ticker, scan-by-date pattern used by getScreener()'s
    // latest-close lookup. scripts/compute-scores.ts is the only writer — one row
    // per ticker per day (a market-cap/screener snapshot, not full history; live
    // quotes and chart history come from Yahoo Finance on demand, not this table).
    index("prices_ticker_date_idx").on(t.ticker, t.date),
  ]
);

// ---------------------------------------------------------------------------
// income_statements
// Quarterly filings only — annual rows are skipped during ingestion because
// the factor engine exclusively uses rolling TTM (4 × quarterly).
//
// EDGAR units note: verify the unitRef on each XBRL concept before storing.
// Some filers report in thousands (USD/shares × 1000); normalize to actual
// dollars/shares before writing to this table.
//
// ebitda is derived at ingest time (operating_income + D&A) when the EBITDA
// XBRL concept is absent. freeCashFlow equivalent is on cash_flow_statements.
// ---------------------------------------------------------------------------
export const incomeStatements = pgTable(
  "income_statements",
  {
    ticker: varchar("ticker", { length: 10 })
      .notNull()
      .references(() => securities.ticker),
    periodEnd: date("period_end").notNull(),
    // 'quarterly' only — annual rows are not ingested (see file header)
    periodType: varchar("period_type", { length: 10 }).notNull(),
    fiscalYear: integer("fiscal_year"),
    fiscalQuarter: smallint("fiscal_quarter"),
    revenue: bigint("revenue", { mode: "number" }),
    costOfRevenue: bigint("cost_of_revenue", { mode: "number" }),
    grossProfit: bigint("gross_profit", { mode: "number" }),
    operatingIncome: bigint("operating_income", { mode: "number" }),
    // Derived at ingest: operating_income + D&A. Stored to avoid re-derivation
    // in every TTM pass. Null when both EBITDA concept and D&A are unavailable.
    ebitda: bigint("ebitda", { mode: "number" }),
    interestExpense: bigint("interest_expense", { mode: "number" }),
    netIncome: bigint("net_income", { mode: "number" }),
    epsDiluted: doublePrecision("eps_diluted"),
    // Diluted share count from income statement — distinct from securities.shares_outstanding
    // (basic/outstanding, used for market cap). Use sharesDiluted for P/E.
    sharesDiluted: bigint("shares_diluted", { mode: "number" }),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.ticker, t.periodEnd, t.periodType] }),
    // TTM aggregation: fetch 4 most recent quarterly rows per ticker.
    // Leading equality on ticker + periodType, scan descending by periodEnd.
    index("is_ticker_type_end_idx").on(t.ticker, t.periodType, t.periodEnd),
  ]
);

// ---------------------------------------------------------------------------
// balance_sheets
// Stock items (point-in-time snapshot). TTM uses the single most recent
// quarterly row — not a sum.
// tangibleBookValue: derive as (totalAssets - goodwillAndIntangibles) when
// the XBRL concept is absent.
// ---------------------------------------------------------------------------
export const balanceSheets = pgTable(
  "balance_sheets",
  {
    ticker: varchar("ticker", { length: 10 })
      .notNull()
      .references(() => securities.ticker),
    periodEnd: date("period_end").notNull(),
    periodType: varchar("period_type", { length: 10 }).notNull(),
    totalAssets: bigint("total_assets", { mode: "number" }),
    currentAssets: bigint("current_assets", { mode: "number" }),
    cashAndEquivalents: bigint("cash_and_equivalents", { mode: "number" }),
    totalLiabilities: bigint("total_liabilities", { mode: "number" }),
    currentLiabilities: bigint("current_liabilities", { mode: "number" }),
    totalDebt: bigint("total_debt", { mode: "number" }),
    longTermDebt: bigint("long_term_debt", { mode: "number" }),
    totalEquity: bigint("total_equity", { mode: "number" }),
    bookValuePerShare: doublePrecision("book_value_per_share"),
    tangibleBookValue: bigint("tangible_book_value", { mode: "number" }),
    goodwillAndIntangibles: bigint("goodwill_and_intangibles", {
      mode: "number",
    }),
    // Point-in-time share count from the filing's cover page (dei:EntityCommonStockSharesOutstanding),
    // "as of" the filing date rather than a weighted average over the period. This is the correct
    // input for CURRENT market cap — income_statements.sharesDiluted is a weighted average over the
    // reporting quarter, which understates share count for names with a large recent issuance (e.g.
    // an all-stock acquisition closing near/after quarter-end) until the average "catches up" a
    // quarter or two later. Falls back to sharesDiluted in compute-scores.ts when unavailable.
    sharesOutstandingCover: bigint("shares_outstanding_cover", {
      mode: "number",
    }),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.ticker, t.periodEnd, t.periodType] }),
    index("bs_ticker_type_end_idx").on(t.ticker, t.periodType, t.periodEnd),
  ]
);

// ---------------------------------------------------------------------------
// cash_flow_statements
// freeCashFlow is derived at ingest (operatingCashFlow - capitalExpenditures)
// and stored to avoid re-derivation in the TTM pass.
// ---------------------------------------------------------------------------
export const cashFlows = pgTable(
  "cash_flow_statements",
  {
    ticker: varchar("ticker", { length: 10 })
      .notNull()
      .references(() => securities.ticker),
    periodEnd: date("period_end").notNull(),
    periodType: varchar("period_type", { length: 10 }).notNull(),
    operatingCashFlow: bigint("operating_cash_flow", { mode: "number" }),
    capitalExpenditures: bigint("capital_expenditures", { mode: "number" }),
    // Derived at ingest: operating_cash_flow - capital_expenditures
    freeCashFlow: bigint("free_cash_flow", { mode: "number" }),
    dividendsPaid: bigint("dividends_paid", { mode: "number" }),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.ticker, t.periodEnd, t.periodType] }),
    index("cf_ticker_type_end_idx").on(t.ticker, t.periodType, t.periodEnd),
  ]
);

// ---------------------------------------------------------------------------
// factor_scores
// One row per (ticker, computed_date, factor). Written daily by compute-scores.ts.
//
// peer_sector / peer_size capture the effective peer group used — peer_size
// may differ from the security's own size_bucket when the sector-only fallback
// ('all') was triggered due to an undersized exact-match group.
//
// subScores JSONB shape:
//   { [metric_key]: { raw_value: number | null, percentile: number | null, available: boolean } }
// ---------------------------------------------------------------------------
export const factorScores = pgTable(
  "factor_scores",
  {
    ticker: varchar("ticker", { length: 10 })
      .notNull()
      .references(() => securities.ticker),
    computedDate: date("computed_date").notNull(),
    // 'value' | 'quality' | 'growth' | 'momentum' | 'financial_health'
    factor: varchar("factor", { length: 50 }).notNull(),
    // 0–100 peer percentile; null when completeness is too low to score
    score: doublePrecision("score"),
    // 0–1 fraction of this sector's defined sub-metrics that were available
    completeness: doublePrecision("completeness"),
    // Sector and effective size bucket this score was computed within
    peerSector: varchar("peer_sector", { length: 100 }),
    // 'large' | 'mid' | 'small' | 'all' ('all' = sector-only fallback was used)
    peerSize: varchar("peer_size", { length: 10 }),
    // Actual number of companies in the pool for this factor computation
    peerN: integer("peer_n"),
    subScores: jsonb("sub_scores"),
  },
  (t) => [
    primaryKey({ columns: [t.ticker, t.computedDate, t.factor] }),
    // Stock detail: "give me AAPL's latest value score"
    // → WHERE ticker = 'AAPL' AND factor = 'value' ORDER BY computed_date DESC LIMIT 1
    index("fs_ticker_factor_date_idx").on(t.ticker, t.factor, t.computedDate),
    // Screener: "all companies with value score > 60 as of today"
    // → WHERE computed_date = '2026-06-24' AND factor = 'value' AND score > 60
    index("fs_date_factor_idx").on(t.computedDate, t.factor),
  ]
);

// ---------------------------------------------------------------------------
// Weekly incremental fundamentals refresh state (scripts/refresh-fundamentals.ts)
//
// fundamentals_refresh_state: one row — the last EDGAR daily-index date whose filings
// were fully recorded below. The next run resumes from the day after.
// fundamentals_filings: 10-K/10-Q filings (incl. amendments) seen in those indexes for
// universe companies. 'pending' until the filing shows up in Company Facts and the
// importer has re-run for that company; then 'imported'. 'failed' after repeated
// fetch/write errors; 'expired' if Company Facts never picks it up.
// ---------------------------------------------------------------------------

export const fundamentalsRefreshState = pgTable("fundamentals_refresh_state", {
  id: smallint("id").primaryKey().default(1),
  lastScannedIndexDate: date("last_scanned_index_date").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const fundamentalsFilings = pgTable(
  "fundamentals_filings",
  {
    accession: varchar("accession", { length: 25 }).notNull(),
    cik: varchar("cik", { length: 20 }).notNull(),
    form: varchar("form", { length: 20 }).notNull(),
    filedDate: date("filed_date").notNull(),
    // 'pending' | 'imported' | 'failed' | 'expired'
    status: varchar("status", { length: 10 }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.accession, t.cik] }),
    index("ff_status_idx").on(t.status),
  ]
);
