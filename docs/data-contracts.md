# Prolepsy — Data Contracts

This document is the source of truth for every assumption made during ingestion,
normalization, and score computation. Any script that reads or writes financial
data must conform to these contracts. When a contract changes, update this file
and bump the affected script's header comment.

---

## 1. Financial Metric Units

All financial statement values are stored in **actual US dollars** (or actual
share counts), never thousands, millions, or cents. Normalization to actual
units is the ingestion layer's responsibility before any INSERT or UPSERT.

| Column | Table | Unit | Notes |
|--------|-------|------|-------|
| `revenue` | `income_statements` | USD (actual) | |
| `cost_of_revenue` | `income_statements` | USD (actual) | |
| `gross_profit` | `income_statements` | USD (actual) | |
| `operating_income` | `income_statements` | USD (actual) | |
| `ebitda` | `income_statements` | USD (actual) | Derived at ingest — see §3 |
| `interest_expense` | `income_statements` | USD (actual) | |
| `net_income` | `income_statements` | USD (actual) | |
| `eps_diluted` | `income_statements` | USD per share | Raw ratio — no unit scaling |
| `shares_diluted` | `income_statements` | Share count (actual) | Used for P/E denominator — distinct from `shares_outstanding` |
| `total_assets` | `balance_sheets` | USD (actual) | |
| `current_assets` | `balance_sheets` | USD (actual) | |
| `cash_and_equivalents` | `balance_sheets` | USD (actual) | |
| `total_liabilities` | `balance_sheets` | USD (actual) | |
| `current_liabilities` | `balance_sheets` | USD (actual) | |
| `total_debt` | `balance_sheets` | USD (actual) | |
| `long_term_debt` | `balance_sheets` | USD (actual) | |
| `total_equity` | `balance_sheets` | USD (actual) | |
| `book_value_per_share` | `balance_sheets` | USD per share | Raw ratio — no unit scaling |
| `tangible_book_value` | `balance_sheets` | USD (actual) | Derived if absent — see §3 |
| `goodwill_and_intangibles` | `balance_sheets` | USD (actual) | |
| `operating_cash_flow` | `cash_flow_statements` | USD (actual) | |
| `capital_expenditures` | `cash_flow_statements` | USD (actual) | Stored as positive number |
| `free_cash_flow` | `cash_flow_statements` | USD (actual) | Derived at ingest — see §3 |
| `dividends_paid` | `cash_flow_statements` | USD (actual) | Stored as positive number |
| `shares_outstanding` | `securities` | Share count (actual) | From FMP profile — used for market cap |
| `open/high/low/close/adj_close` | `prices` | USD per share | |
| `volume` | `prices` | Share count (actual) | |

### Share count distinction

`securities.shares_outstanding` comes from the FMP company profile and is used
exclusively for computing **market cap** (`price × shares_outstanding`). It
represents basic shares outstanding.

`income_statements.shares_diluted` comes from EDGAR and is used exclusively for
**EPS** (`net_income / shares_diluted`) and **P/E** (`price / eps_diluted`). It
represents the diluted share count and is always ≥ `shares_outstanding`.

Do not mix these two columns.

---

## 2. EDGAR Normalization Rules

### 2.1 Units detection

Every XBRL `fact` in the EDGAR `companyfacts` JSON includes a `units` key. Check
it before storing:

```
"units": { "USD": [...] }           → values are in actual dollars ✓
"units": { "USD/shares": [...] }    → per-share ratio, no scaling ✓
"units": { "shares": [...] }        → share counts ✓
```

Some filers accompany filings with the statement annotation
`"entityCommonStockSharesOutstanding"` whose unit may be `shares` but the value
is already in actual shares — no scaling needed.

**There is no legitimate case where EDGAR reports financial statement line items in
thousands.** If a value looks suspiciously small (e.g., Apple revenue = 383,285
instead of ~383 billion), re-examine the XBRL concept being read — a different
concept with a `/1000` scale is a sign the wrong concept was selected. The XBRL
concept priority list in `src/lib/ingestion/edgar-client.ts` should already avoid
this, but add a sanity check: if `revenue` for a large-cap company is < $1 million,
log a warning and skip the period.

### 2.2 Period filtering

EDGAR returns both `form: "10-Q"` (quarterly) and `form: "10-K"` (annual) facts
interleaved. **Only ingest rows where `form === "10-Q"`** (or equivalent non-annual
filings for foreign private issuers using 20-F). Discard 10-K rows entirely — see
§4 for rationale.

Use `period.startDate` and `period.endDate` to identify the fiscal quarter.
`endDate` maps to `period_end` in the schema; `fiscal_quarter` is derived from
the number of months between `startDate` and `endDate` (≈3 months = Q, ≈12 months
= annual — skip the latter).

### 2.3 Concept priority and fallback

Use the priority list in `src/lib/ingestion/edgar-client.ts`
(`XBRL_CONCEPT_PRIORITIES`). Take the **first concept present** in the company's
filing data. Log which concept was resolved per company per period so audit trails
exist when spot-checking values.

### 2.4 Derived values computed at ingest time

Compute these before writing — do not store intermediate XBRL values:

| Stored column | Derivation | Condition |
|---|---|---|
| `ebitda` | `operating_income + depreciation_and_amortization` | When EBITDA XBRL concept is absent. Null if D&A is also absent. |
| `tangible_book_value` | `total_assets - goodwill_and_intangibles` | When TBV XBRL concept is absent. |
| `free_cash_flow` | `operating_cash_flow - capital_expenditures` | Always derived — EDGAR does not report FCF directly. |

`capital_expenditures` from EDGAR (`PaymentsToAcquirePropertyPlantAndEquipment`)
is reported as a **negative cash flow** in some filings and **positive** in others.
Normalize to **positive** before storing and before computing FCF:
`free_cash_flow = operating_cash_flow - abs(capital_expenditures)`.

---

## 3. Quarterly-Only Ingestion Policy

The factor engine computes **trailing twelve months (TTM)** figures by summing the
four most recent quarterly rows. Annual filings are redundant given this approach
and are not ingested.

Rationale: Annual 10-K filings are published 60–90 days after fiscal year end.
Quarterly 10-Q filings cover the same periods with a 40–45 day lag. Storing
annuals alongside quarterlies would require deduplication logic and provide no
additional data since TTM from four quarters is arithmetically equivalent to the
annual figure for flow items. Skipping annuals keeps the ingestion pipeline simple
and the tables lean.

If a future factor requires annual-only data (e.g., auditor opinion, annual
guidance), revisit this policy and add `period_type = 'annual'` rows at that time.
The schema already supports it (`period_type varchar(10)` accepts any string).

---

## 4. Size Bucket Definitions

`securities.size_bucket` uses three buckets based on **market capitalization**
(`price × shares_outstanding`), recomputed daily in `scripts/compute-scores.ts`.

| Bucket | Market Cap Range | Approximate coverage |
|--------|-----------------|----------------------|
| `large` | ≥ $10 billion | S&P 500 majority |
| `mid` | $2 billion – $10 billion | S&P 400 |
| `small` | < $2 billion | S&P 600 |

Bucket assignment is point-in-time. A company that crosses a boundary during the
day will be reassigned in the next daily run. `securities.updated_at` records when
the last reassignment occurred.

There is no `micro` or `mega` bucket. These three buckets align with the S&P 1500
composite index structure that defines the universe.

---

## 5. Peer Group Fields on `factor_scores`

Each `factor_scores` row carries three peer group fields that together describe
exactly which pool of companies was used for the percentile computation.

### `peer_sector` — `varchar(100)`

The GICS sector name the computation was scoped to. This is always equal to the
security's own `gics_sector`. Stored on `factor_scores` so the row is
self-describing without a join to `securities`.

Example: `"Information Technology"`

### `peer_size` — `varchar(10)`

The **effective** size bucket used for this computation. This may differ from the
security's own `size_bucket` when the sector-only fallback was triggered.

| Value | Meaning |
|-------|---------|
| `'large'` | Scored within Large-Cap peers in this sector |
| `'mid'` | Scored within Mid-Cap peers in this sector |
| `'small'` | Scored within Small-Cap peers in this sector |
| `'all'` | Sector-only fallback: the exact (sector, size) bucket had fewer than `MIN_PEER_GROUP_SIZE` (10) companies, so all sizes in the sector were pooled |

The UI displays this value as: `"Compared against N Large-Cap Technology companies"`
(size + sector) when `peer_size ≠ 'all'`, or `"Compared against N Technology
companies (all sizes)"` when `peer_size = 'all'`.

### `peer_n` — `integer`

The **actual number of companies** whose data was used in the percentile ranking
for this specific factor on this specific date. This is distinct from the total
count of securities in the (sector, size) group because:

- Some companies in the pool may have had insufficient data for a given metric
  and were excluded from that metric's ranking
- `peer_n` reflects the minimum across sub-metrics (the effective pool floor)

The UI always shows `peer_n`, not a static group count. This is intentional: a
score of 85/100 means "better than 85% of the N companies that had scoreable
data," not "better than 85% of all companies in the sector."

---

## 6. Null-Handling Policy for Missing Factors

### Sub-metric level

A sub-metric is marked `available: false` and receives `percentile: null` when:

- The raw value cannot be computed (required inputs are null in the DB)
- A required denominator is zero or negative (e.g., P/E when `net_income ≤ 0`)
- The metric is explicitly excluded for this sector (e.g., `ev_ebitda` for Financials)

A null percentile does not propagate to adjacent sub-metrics. Each is evaluated
independently.

### Factor score level

`factor_scores.score` is `null` when **no sub-metrics** were available (i.e.,
`completeness = 0`). This is distinct from a score of 0, which means "scored
last among peers."

`factor_scores.completeness` is always written (0–1), never null, even when
`score` is null.

### UI rendering rules (derived from this contract)

| Condition | Display |
|-----------|---------|
| `score` is null | "Insufficient data" label; factor excluded from composite |
| `completeness < 0.5` | Score shown with amber warning: "⚠ Limited data" |
| `completeness ≥ 0.5` | Score shown normally with completeness percentage |
| `peer_size = 'all'` | Disclosure: "all sizes" qualifier on peer group label |
| `peer_n ≤ 1` | All percentiles set to 50; note shown: "too few peers to rank" |

### Composite score

The composite score shown on the radar chart is the **mean of all non-null factor
scores** for the company on the latest `computed_date`. Factors with `score = null`
are excluded from the average. If all five factors are null, no composite is shown.

---

## 7. FMP Data Rules

### Daily price batch

FMP's `/v3/quotes` batch endpoint returns current-session data. After market close,
`price` reflects the closing price. Before market open, it reflects the prior
session close. The ingestion script (`scripts/refresh-prices.ts`) runs after
market close (4:30 PM ET or later) to ensure `close` reflects the completed
session.

`adj_close` is populated from FMP's historical endpoint (`/v3/historical-price-full`)
during the initial seed, which provides split/dividend-adjusted closes. The daily
refresh does not re-fetch adjusted closes for historical dates — only the new
trading day's row is inserted.

### Profile data

FMP's `/v3/profile/{ticker}` provides `mktCap`, `sharesOutstanding`, `sector`
(GICS sector name), and `exchangeShortName`. The `sector` field is the GICS sector
label (e.g., `"Information Technology"`), not the numeric code. The `gicsSectorCode`
column is populated by mapping the label to the standard GICS code table in
`src/lib/ingestion/fmp-client.ts`.
