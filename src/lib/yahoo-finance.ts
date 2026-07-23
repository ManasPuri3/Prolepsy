/**
 * Single interface for all market data — nothing else in the app should import
 * `yahoo-finance2` directly.
 *
 * `getHistoricalPrices()` derives a quote from the same `chart()` response's `meta`
 * (regularMarketPrice vs previousClose) whenever possible, so the common case is one
 * Yahoo Finance request per page view instead of two. `getQuote()` is a standalone
 * fallback for when that derived quote is unavailable.
 *
 * Retries (`{ retries }`) default to 0 so interactive page-load callers fail fast rather
 * than blocking on a slow Yahoo response; the daily batch passes `{ retries: 3 }` since a
 * ~1,500-ticker run will hit occasional transient failures.
 */

import YahooFinance from "yahoo-finance2";

const yahooFinance = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

export type YfPricePoint = {
  date:   string; // "YYYY-MM-DD"
  open:   number | null;
  high:   number | null;
  low:    number | null;
  close:  number;
  volume: number | null;
};

export type YfQuote = {
  price:     number;
  change:    number;
  changePct: number;
};

export type YfSplitEvent = { date: string; numerator: number; denominator: number };

export type YfHistory = {
  points: YfPricePoint[];    // ascending date order
  quote:  YfQuote | null;    // derived from chart() meta; null if meta lacked the needed fields
  splits: YfSplitEvent[];    // stock splits within the fetched window, ascending date order
};

export type YfFetchOptions = { retries?: number };

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const HISTORY_CACHE_TTL_MS = 5 * 60 * 1000;  // 5 minutes
const QUOTE_CACHE_TTL_MS   = 30 * 1000;      // 30 seconds
const RETRY_BASE_DELAY_MS  = 1000;           // 1s, 2s, 4s

type CacheEntry<T> = { value: T; fetchedAt: number };
const historyCache = new Map<string, CacheEntry<YfHistory>>();
const quoteCache   = new Map<string, CacheEntry<YfQuote | null>>();

// ---------------------------------------------------------------------------
// Retry
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Permanent failures (unknown symbol, validation errors) are not worth retrying. */
function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  const msg = err.message.toLowerCase();
  if (msg.includes("not found") || msg.includes("no data found") || msg.includes("invalid")) {
    return false;
  }
  return true; // network errors, timeouts, 429/5xx, and anything unrecognized
}

async function withRetry<T>(fn: () => Promise<T>, opts?: YfFetchOptions): Promise<T> {
  const retries = opts?.retries ?? 0;
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt);
      attempt++;
    }
  }
}

// ---------------------------------------------------------------------------
// Historical prices (+ derived quote)
// ---------------------------------------------------------------------------

async function fetchHistoryUncached(ticker: string): Promise<YfHistory> {
  const period2 = new Date();
  const period1 = new Date(period2);
  period1.setFullYear(period1.getFullYear() - 5);

  const result = await yahooFinance.chart(ticker, {
    period1,
    period2,
    interval: "1d",
    // "split" costs nothing extra on this same request — used by compute-scores.ts
    // to catch a corporate action that happened after the last EDGAR filing's
    // period_end but before today, which would otherwise leave a pre-split share
    // count paired against an already-split-adjusted live price (Mueller
    // Industries' 2026-07-01 2:1 split understated its market cap by exactly 2x
    // until this was added).
    events: "split",
  });

  // Prefer split/dividend-adjusted close (matches this codebase's prior convention of
  // always using adjusted close for both display and return calculations) — Yahoo's
  // chart() includes `adjclose` alongside the raw OHLC by default for daily data.
  const points: YfPricePoint[] = result.quotes
    .map((q) => ({ ...q, adjustedClose: q.adjclose ?? q.close }))
    .filter((q) => q.adjustedClose != null && Number.isFinite(q.adjustedClose))
    .map((q) => ({
      date:   q.date.toISOString().slice(0, 10),
      open:   q.open ?? null,
      high:   q.high ?? null,
      low:    q.low ?? null,
      close:  q.adjustedClose as number,
      volume: q.volume ?? null,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const meta = result.meta;
  // meta.previousClose is yesterday's close but is often absent on this endpoint;
  // meta.chartPreviousClose is NOT a substitute — it's the close just before
  // `period1` (i.e. ~5 years ago here), which would silently produce a wildly
  // wrong "day change". Fall back to the second-to-last point in our own fetched
  // series instead, which is unambiguously yesterday's close.
  const prevClose =
    meta.previousClose ?? (points.length >= 2 ? points[points.length - 2].close : null);

  let quote: YfQuote | null = null;
  if (meta.regularMarketPrice != null && prevClose != null && prevClose !== 0) {
    const change = meta.regularMarketPrice - prevClose;
    quote = {
      price:     meta.regularMarketPrice,
      change,
      changePct: (change / prevClose) * 100,
    };
  }

  const splits: YfSplitEvent[] = (result.events?.splits ?? [])
    .map((s) => ({
      date:        s.date.toISOString().slice(0, 10),
      numerator:   s.numerator,
      denominator: s.denominator,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { points, quote, splits };
}

/** ~5 years of daily OHLCV, ascending date order, plus a quote derived from the same request. */
export async function getHistoricalPrices(
  ticker: string,
  opts?: YfFetchOptions,
): Promise<YfHistory> {
  const now = Date.now();
  const cached = historyCache.get(ticker);
  if (cached && now - cached.fetchedAt < HISTORY_CACHE_TTL_MS) return cached.value;

  try {
    const value = await withRetry(() => fetchHistoryUncached(ticker), opts);
    historyCache.set(ticker, { value, fetchedAt: now });
    return value;
  } catch {
    return { points: [], quote: null, splits: [] };
  }
}

// ---------------------------------------------------------------------------
// Standalone quote (fallback only — prefer getHistoricalPrices()'s embedded quote)
// ---------------------------------------------------------------------------

async function fetchQuoteUncached(ticker: string): Promise<YfQuote | null> {
  const q = await yahooFinance.quote(ticker);
  if (q.regularMarketPrice == null) return null;
  return {
    price:     q.regularMarketPrice,
    change:    q.regularMarketChange ?? 0,
    changePct: q.regularMarketChangePercent ?? 0,
  };
}

export async function getQuote(
  ticker: string,
  opts?: YfFetchOptions,
): Promise<YfQuote | null> {
  const now = Date.now();
  const cached = quoteCache.get(ticker);
  if (cached && now - cached.fetchedAt < QUOTE_CACHE_TTL_MS) return cached.value;

  try {
    const value = await withRetry(() => fetchQuoteUncached(ticker), opts);
    quoteCache.set(ticker, { value, fetchedAt: now });
    return value;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Share count (fallback only — used by compute-scores.ts when EDGAR has no
// fresh sharesOutstanding for a ticker, e.g. dual-class filers whose XBRL
// cover-page/diluted-share concepts go dimensioned per class and stop
// resolving via edgar-client.ts's flat concept extraction)
// ---------------------------------------------------------------------------

/** Not cached — called for a small, known set of EDGAR-gap tickers, not the whole universe. */
export async function getSharesOutstanding(
  ticker: string,
  opts?: YfFetchOptions,
): Promise<number | null> {
  try {
    return await withRetry(async () => {
      const q = await yahooFinance.quote(ticker);
      return q.sharesOutstanding ?? null;
    }, opts);
  } catch {
    return null;
  }
}
