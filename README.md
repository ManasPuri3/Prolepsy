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
| Styling | Tailwind CSS + shadcn/ui tokens |
| Charts | lightweight-charts (price), SVG radar (factors) |

---

## Getting started

### 1. Clone and install

```bash
git clone https://github.com/your-username/prolepsy.git
cd prolepsy
npm install
```

### 2. Set up environment variables

```bash
cp .env.example .env.local
# Fill in DATABASE_URL, TIINGO_TOKEN, FINNHUB_TOKEN
```

See `.env.example` for descriptions of each variable.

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

### 6. Seed price history (~2 days, rate-limited)

Tiingo free tier: 50 requests/hour, 1,000/day. The script tracks rate-limit state across runs:

```bash
npx tsx scripts/seed-prices.ts --resume
```

Schedule hourly via Windows Task Scheduler to run unattended:

```
schtasks /create /tn "Prolepsy-SeedPrices" ^
  /tr "cmd /c \"cd /d C:\path\to\Prolepsy && npx tsx scripts/seed-prices.ts --resume\"" ^
  /sc HOURLY /f
```

Remove the task when seeding is complete:

```
schtasks /delete /tn "Prolepsy-SeedPrices" /f
```

### 7. Compute factor scores

```bash
npx tsx scripts/compute-scores.ts
```

Generates peer-relative percentile scores for all five factors. Run once after seeding, then daily after `refresh-prices.ts`.

### 8. Start the app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## Daily maintenance

After initial seeding, two scripts keep data fresh:

```bash
# After market close — updates prices and market caps
npx tsx scripts/refresh-prices.ts

# After refresh-prices — recomputes all factor scores
npx tsx scripts/compute-scores.ts
```

---

## Factor definitions

| Factor | Metrics |
|---|---|
| Value | P/E (TTM), EV/EBITDA, P/FCF, P/B |
| Quality | ROIC, Gross Margin, Operating Margin, Revenue Stability |
| Growth | Revenue Growth (YoY), EPS Growth (YoY), FCF Growth (YoY), Revenue CAGR (3yr) |
| Momentum | 12-1 Month Return, 1-Month Return, Sector-Relative Momentum |
| Financial Health | Net Debt/EBITDA, Interest Coverage, Current Ratio |

Sector overrides apply for Financials (sector code 40) and Real Estate (60). See `src/lib/factors/definitions.ts`.

---

## Data sources

| Data | Source | Rate limit |
|---|---|---|
| S&P 500 universe | FMP `/v3/sp500_constituent` | 1 request |
| S&P 400/600 universe | Static CSVs from iShares | None |
| Quarterly financials | SEC EDGAR XBRL API | 10 req/sec, no daily limit |
| Historical prices | Tiingo EOD API | 50/hour, 1,000/day (free tier) |
| Daily price refresh | Finnhub batch quote | Free tier sufficient |

---

## Deployment (Vercel)

Set these environment variables in the Vercel dashboard:

| Variable | Required at runtime | Notes |
|---|---|---|
| `DATABASE_URL` | Yes | Use the transaction pooler URL (port 6543) |
| `FINNHUB_TOKEN` | For daily refresh cron | Not needed for Next.js API routes |
| `TIINGO_TOKEN` | For initial seeding only | Not needed at runtime |
