// Finnhub Market Data API client — free tier: 60 req/min, no daily limit.
//
// Endpoint used:
//   /quote  — current OHLC price; used by refresh-prices.ts for daily updates
//
// NOTE: /stock/candle is a premium-only endpoint on Finnhub and returns 403
// on the free tier. Historical price seeding uses Tiingo instead (see
// tiingo-client.ts and seed-prices.ts).
//
// Auth: FINNHUB_TOKEN in .env.local
// Free token at https://finnhub.io

const BASE = "https://finnhub.io/api/v1";
const DELAY_MS = 1100; // ~54 req/min — safely under 60/min free-tier limit

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type FinnhubQuote = {
  c:  number; // current price
  d:  number; // change (absolute)
  dp: number; // change (percent)
  h:  number; // day high
  l:  number; // day low
  o:  number; // day open
  pc: number; // previous close
  t:  number; // Unix timestamp
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class FinnhubClient {
  constructor(private token: string) {}

  private async get<T>(path: string): Promise<T | null> {
    await sleep(DELAY_MS);
    const sep = path.includes("?") ? "&" : "?";
    const url = `${BASE}${path}${sep}token=${this.token}`;
    const res = await fetch(url);

    if (res.status === 429) {
      console.warn("  Finnhub 429 — backing off 30s");
      await sleep(30_000);
      const retry = await fetch(url);
      if (!retry.ok) {
        console.error(`  Finnhub ${retry.status} on retry for ${path}`);
        return null;
      }
      return retry.json() as Promise<T>;
    }

    if (!res.ok) {
      console.error(`  Finnhub ${res.status} on ${path}`);
      return null;
    }

    return res.json() as Promise<T>;
  }

  /**
   * Fetch the current real-time quote for a single ticker.
   *
   * Returns current OHLC + previous close. No volume.
   * The `c` field is the current price (last trade or session close).
   *
   * Used by refresh-prices.ts for daily price updates.
   */
  async getQuote(symbol: string): Promise<FinnhubQuote | null> {
    const data = await this.get<FinnhubQuote>(`/quote?symbol=${symbol}`);
    // Finnhub returns { c: 0, ... } when ticker is unknown; treat as no data
    if (!data || data.c === 0) return null;
    return data;
  }

}
