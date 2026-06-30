# Prolepsy — Equity Research Screener

Cross-sectional equity research tool for the S&P 1500. Scores US companies across five factor dimensions — Value, Quality, Growth, Momentum, and Financial Health — using peer-relative percentile rankings within GICS sector × market-cap tier buckets.

Scores are descriptive peer comparisons, not return predictions.

---

## Stack

| Layer | Choice |
|---|---|
| Framework | Next.js 14 (App Router) |
| Language | TypeScript throughout |
| Database | Supabase (managed Postgres) |
| ORM | Drizzle ORM |
| Market data | Yahoo Finance (`yahoo-finance2`) — single provider, no API key |
| Styling | Tailwind CSS + shadcn/ui tokens |
| Charts | lightweight-charts (price), SVG radar (factors) |

---

## Architecture: live data vs. computed signals

The app cleanly separates two kinds of data:

- **Live, on-demand (Yahoo Finance, never stored):** the stock detail page's header quote
  and price chart. Every page view fetches directly from Yahoo Finance via
  `src/lib/yahoo-finance.ts` — the only module in the app that talks to Yahoo. No database
  involved, no merge logic, no staleness window beyond a short in-memory cache (5 min for
  history, 30 s for quotes).
- **Computed daily, database-backed:** factor scores, composite scores, the homepage
  leaderboard, and the screener. All of this comes from `factor_scores`, written once a day
  by `scripts/compute-scores.ts` — the single batch job that fetches every active ticker's
  history from Yahoo Finance, computes raw metrics and peer-relative percentiles, and upserts
  the results. The `prices` table is *not* a price history anymore; it holds one row per
  ticker per day (a market-cap snapshot for the screener), written only by this batch.

This means the database is the source of truth for *research signals*, never for live prices.

---

## Getting started

### 1. Clone and install

```bash
git clone https://github.com/ManasPuri3/Prolepsy.git
cd prolepsy
npm install
```

### 2. Set up environment variables

```bash
cp .env.example .env.local
# Fill in DATABASE_URL (and EDGAR_USER_AGENT for fundamentals ingestion)
```

Yahoo Finance needs no API key. See `.env.example` for the full variable list.

### 3. Run database migrations

```bash
npx drizzle-kit migrate
```

### 4. Seed the universe (~5 minutes)

Download fresh S&P 500/400/600 constituent CSVs from iShares (see `data/README.md`), then:

```bash
npx tsx scripts/seed-universe.ts
```

This populates ~1,500 securities with GICS sector, size bucket, and SEC CIK.

### 5. Seed fundamentals (~2–3 hours, no rate limit)

Pulls quarterly income statements, balance sheets, and cash flows from SEC EDGAR XBRL API:

```bash
npx tsx scripts/seed-fundamentals.ts
```

### 6. Compute factor scores

```bash
npx tsx scripts/compute-scores.ts
```

This is the only price-related step — no separate historical backfill, no rate-limit waiting.
For every active ticker it fetches ~5 years of daily history from Yahoo Finance (8 concurrent
requests, retried on transient failures), computes raw metrics + peer-relative percentile
scores for all five factors, and writes a daily price snapshot for the screener. A full run
over the S&P 1500 takes roughly 1–2 minutes.

### 7. Start the app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## Daily maintenance

One script keeps both research signals and the screener's price snapshot fresh:

```bash
npx tsx scripts/compute-scores.ts
```

Run it once a day (after market close is reasonable, though Yahoo Finance has no rate limit
forcing a specific time). It's safe to re-run — every write is an idempotent upsert, so a
crashed or re-triggered run never duplicates data. A ticker whose Yahoo Finance fetch fails
(after 3 retries) is simply skipped for that day; it keeps its last successful values rather
than being overwritten with nulls.

In production this should run on a schedule — see **Deployment** below.

---

## Factor definitions

| Factor | Metrics |
|---|---|
| Value | P/E (TTM), EV/EBITDA, P/FCF, P/B |
| Quality | ROIC, Gross Margin, Operating Margin, Revenue Stability |
| Growth | Revenue Growth (YoY), EPS Growth (YoY), FCF Growth (YoY), Revenue CAGR (3yr) |
| Momentum | 12-1 Mo Return (40%), 3-1 Mo Return (20%), Risk-Adjusted Momentum (20%), Trend Consistency (20%) |
| Financial Health | Net Debt/EBITDA, Interest Coverage, Current Ratio |

Momentum is the one weighted factor — every other factor is an equal-weighted mean of its
sub-metrics. It's also all-or-nothing: a ticker needs 253+ daily price points (a full trailing
252-trading-day window) or every momentum sub-metric is `null` rather than partially computed.

Sector overrides apply for Financials (sector code 40) and Real Estate (60). See
`src/lib/factors/definitions.ts`.

---

## Data sources

| Data | Source | Notes |
|---|---|---|
| S&P 500 universe | FMP `/v3/sp500_constituent` | 1 request, one-time |
| S&P 400/600 universe | Static CSVs from iShares | None |
| Quarterly financials | SEC EDGAR XBRL API | 10 req/sec, no daily limit |
| Live quote + price history | Yahoo Finance (`yahoo-finance2`) | No API key, no documented hard rate limit; unofficial wrapper around undocumented endpoints — treat as best-effort, not SLA-backed |

---

## Deployment (Vercel)

Set these environment variables in the Vercel dashboard:

| Variable | Required at runtime | Notes |
|---|---|---|
| `DATABASE_URL` | Yes | Use the transaction pooler URL (port 6543) — see note below |
| `EDGAR_USER_AGENT` | For fundamentals ingestion only | Not needed by the Next.js app itself |

No market-data API key is required — Yahoo Finance needs none.

**Use the pooler URL, not the direct connection.** Supabase's direct-connection hostname
(`db.<project-ref>.supabase.co:5432`) can be **IPv6-only** depending on your project — confirmed
on this project (no IPv4 A record). Most serverless/CI runners (Vercel functions, GitHub Actions)
don't have reliable outbound IPv6 and will fail with `ENETUNREACH`. The transaction pooler
(`aws-0-<region>.pooler.supabase.com:6543`, found in Supabase Dashboard → Connect → Connection
string → "Transaction pooler") is IPv4-compatible and works everywhere. The direct connection is
fine for local dev (works from this machine) but should not be assumed to work elsewhere.

### Daily batch (`compute-scores.ts`)

Vercel only executes code in response to HTTP requests (or a Cron-triggered route) — it does
not run standalone Node scripts the way `npx tsx` does locally. The daily batch runs instead
via a scheduled **GitHub Actions workflow** (`.github/workflows/compute-scores.yml`), which
checks out the repo and runs `npx tsx scripts/compute-scores.ts` against production on a cron
schedule (default 21:30 UTC daily — adjust in the workflow file). It needs a `DATABASE_URL`
repository secret (Settings → Secrets and variables → Actions) set to the **pooler** URL, for
the same IPv6 reason as above — GitHub Actions runners hit `ENETUNREACH` against the direct
connection. You can also trigger it on demand from the Actions tab ("Run workflow").
