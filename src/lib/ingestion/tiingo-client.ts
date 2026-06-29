// Tiingo EOD Data API — free tier: 500 unique tickers/day, 5 req/sec.
//
// Used by seed-prices.ts for the one-time historical price backfill.
// Daily refresh uses Finnhub /quote (see finnhub-client.ts) — no Tiingo needed there.
//
// Auth: TIINGO_TOKEN in .env.local
// Free token at https://api.tiingo.com (instant sign-up, no credit card)

const BASE = "https://api.tiingo.com";
const DELAY_MS = 210; // ~4.7 req/sec — stays under the 5/sec free-tier rate limit

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type TiingoEodRow = {
  date:      string;  // ISO timestamp: "2024-01-02T00:00:00+00:00"
  open:      number;
  high:      number;
  low:       number;
  close:     number;
  volume:    number;
  adjOpen:   number;
  adjHigh:   number;
  adjLow:    number;
  adjClose:  number;  // split- and dividend-adjusted close
  adjVolume: number;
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

export class TiingoClient {
  constructor(private token: string) {
    if (!token) throw new Error("TiingoClient: token is required");
  }

  /**
   * Fetch all daily EOD bars for a ticker from `fromDate` through today.
   * Returns an empty array for unknown tickers (404) or on error.
   *
   * `fromDate` must be a YYYY-MM-DD string.
   * Prices are split- and dividend-adjusted via the `adjClose` field.
   *
   * Used by seed-prices.ts for the initial 2-year historical seed.
   */
  async getEodPrices(ticker: string, fromDate: string): Promise<TiingoEodRow[]> {
    await sleep(DELAY_MS);
    const url = `${BASE}/tiingo/daily/${ticker}/prices?startDate=${fromDate}&token=${this.token}`;
    const masked = url.replace(this.token, this.token.slice(0, 4) + "***");
    console.log(`  GET ${masked}`);

    const res = await fetch(url, {
      headers: { "Content-Type": "application/json" },
    });

    if (res.status === 404) return [];

    if (!res.ok) {
      const body = await res.text();
      console.error(`  Tiingo ${res.status} for ${ticker}: ${body.slice(0, 300)}`);
      return [];
    }

    return res.json() as Promise<TiingoEodRow[]>;
  }
}
