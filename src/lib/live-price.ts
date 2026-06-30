/**
 * Live price layer — real-time quotes from Finnhub.
 *
 * Designed for per-page-load use in serverless (Vercel) functions:
 * - No artificial delay (unlike FinnhubClient, which throttles for batch scripts)
 * - Module-level in-memory cache (best-effort; resets per cold start / instance)
 * - Hard 5 s network timeout; any failure returns null → callers fall back to DB
 *
 * Rate: Finnhub free tier = 60 req/min. Cache TTL of 45 s means at most one
 * Finnhub call per ticker per warm instance per 45 s, which is well within limits
 * at MVP traffic levels.
 */

export interface LiveQuote {
  price:     number; // current price (Finnhub `c`)
  change:    number; // absolute change (Finnhub `d`)
  changePct: number; // percent change (Finnhub `dp`)
}

type CacheEntry = { quote: LiveQuote; fetchedAt: number };

const CACHE_TTL_MS = 45_000;
const cache = new Map<string, CacheEntry>();

export async function getLivePrice(ticker: string): Promise<LiveQuote | null> {
  const token = process.env.FINNHUB_TOKEN;
  if (!token) return null;

  const now = Date.now();
  const hit = cache.get(ticker);
  if (hit && now - hit.fetchedAt < CACHE_TTL_MS) return hit.quote;

  try {
    const res = await fetch(
      `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(ticker)}&token=${token}`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (!res.ok) return null;

    const data = (await res.json()) as { c: number; d: number; dp: number };
    // Finnhub returns { c: 0 } for unknown/untraded tickers — treat as no data
    if (!data || data.c === 0) return null;

    const quote: LiveQuote = {
      price:     data.c,
      change:    data.d,
      changePct: data.dp,
    };
    cache.set(ticker, { quote, fetchedAt: now });
    return quote;
  } catch {
    return null;
  }
}
