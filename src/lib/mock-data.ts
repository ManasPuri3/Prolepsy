import type {
  EquityDetail,
  FactorScore,
  PricePoint,
  PriceRange,
  SubScore,
} from "./types";

// --- Mock fixtures -----------------------------------------------------------
// Three companies chosen to exercise the full range of UI states:
//   AAPL — full data; classic "expensive but excellent" shape (low Value, high Quality).
//   JPM  — Financials; sector-specific metrics; Financial Health is N/A (completeness 0).
//   HLIO — mid-cap; thin coverage; low-completeness warning on Growth.
// Shapes match src/lib/types.ts so swapping in the real API needs no UI change.

function sub(
  metricKey: string,
  label: string,
  rawDisplay: string | null,
  peerMedianDisplay: string | null,
  percentile: number | null,
  betterIs: "higher" | "lower",
): SubScore {
  const available = percentile !== null;
  return {
    metricKey,
    label,
    rawValue: available ? 1 : null,
    rawDisplay,
    peerMedian: available ? 1 : null,
    peerMedianDisplay,
    percentile,
    available,
    betterIs,
  };
}

// Deterministic mock price path: ~52 weekly closes ending at `end`, with the
// given trailing-year return and a little noise. Seeded so it's stable per ticker.
function makeSeries(seed: number, end: number, yearReturn: number, points = 52): number[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const start = end / (1 + yearReturn);
  const arr: number[] = [];
  for (let i = 0; i < points; i++) {
    const t = i / (points - 1);
    const base = start * (1 - t) + end * t;
    const noise = (rand() - 0.5) * base * 0.05;
    arr.push(Math.round((base + noise) * 100) / 100);
  }
  arr[0] = Math.round(start * 100) / 100;
  arr[points - 1] = end; // pin to current price
  return arr;
}

function factor(
  key: FactorScore["factor"],
  label: string,
  score: number | null,
  peerN: number,
  subScores: SubScore[],
  narrative: string,
): FactorScore {
  const defined = subScores.length;
  const present = subScores.filter((s) => s.available).length;
  return {
    factor: key,
    label,
    score,
    completeness: defined === 0 ? 0 : present / defined,
    peerN,
    subScores,
    narrative,
  };
}

const AAPL: EquityDetail = {
  ticker: "AAPL",
  name: "Apple Inc.",
  exchange: "NASDAQ",
  gicsSector: "Information Technology",
  sizeBucket: "large",
  price: 228.52,
  priceChangePct: 0.84,
  priceSeries: makeSeries(7, 228.52, 0.22),
  marketCap: 3_470_000_000_000,
  peerGroup: {
    gicsSector: "Information Technology",
    sizeBucket: "large",
    label: "Large-Cap Information Technology",
    memberCount: 64,
  },
  lastUpdated: "2026-06-22",
  factors: {
    value: factor(
      "value",
      "Value",
      19,
      64,
      [
        sub("pe_ttm", "P/E (TTM)", "31.2×", "24.8×", 22, "lower"),
        sub("ev_ebitda", "EV / EBITDA", "23.8×", "16.4×", 16, "lower"),
        sub("p_fcf", "P / FCF", "28.1×", "22.0×", 27, "lower"),
        sub("p_b", "P / B", "46.0×", "9.1×", 9, "lower"),
      ],
      "Apple sits in the bottom fifth of large-cap IT on Value. The main driver is a P/B of 46.0× against a peer median of 9.1×; its P/E (31.2×) and EV/EBITDA (23.8×) also trade well above the group.",
    ),
    quality: factor(
      "quality",
      "Quality",
      88,
      64,
      [
        sub("roic", "ROIC", "56.8%", "18.2%", 96, "higher"),
        sub("gross_margin", "Gross margin", "46.2%", "54.0%", 41, "higher"),
        sub("operating_margin", "Operating margin", "31.5%", "22.4%", 90, "higher"),
        sub("revenue_stability", "Revenue stability", "High", "Medium", 84, "higher"),
      ],
      "Apple ranks near the top of its peer group on Quality, led by an ROIC of 56.8% (peer median 18.2%) and a 31.5% operating margin. Gross margin is the one soft spot, just below the hardware-light peer median.",
    ),
    growth: factor(
      "growth",
      "Growth",
      47,
      64,
      [
        sub("revenue_growth_yoy", "Revenue growth (YoY)", "6.1%", "9.4%", 38, "higher"),
        sub("eps_growth_yoy", "EPS growth (YoY)", "11.3%", "12.0%", 49, "higher"),
        sub("fcf_growth_yoy", "FCF growth (YoY)", "9.8%", "8.1%", 58, "higher"),
        sub("revenue_cagr_3yr", "Revenue CAGR (3yr)", "4.7%", "8.9%", 43, "higher"),
      ],
      "Growth is middle-of-the-pack. Cash-flow growth (9.8%) is a touch above peers, but a 4.7% three-year revenue CAGR trails the faster software names in the group.",
    ),
    momentum: factor(
      "momentum",
      "Momentum",
      74,
      64,
      [
        sub("return_12_1", "12–1 month return", "+28.4%", "+14.2%", 79, "higher"),
        sub("return_1m", "1-month return", "+3.1%", "+1.8%", 64, "higher"),
        sub("return_12_1_vs_sector", "Vs. sector", "+12.0pp", "0.0pp", 78, "higher"),
      ],
      "Momentum is firmly above average. A 28.4% twelve-month return (ex the latest month) beats the peer median by a wide margin and outpaces the sector by 12 points.",
    ),
    financial_health: factor(
      "financial_health",
      "Financial Health",
      69,
      64,
      [
        sub("net_debt_ebitda", "Net debt / EBITDA", "0.3×", "0.9×", 71, "lower"),
        sub("interest_coverage", "Interest coverage", "41×", "18×", 73, "higher"),
        sub("current_ratio", "Current ratio", "0.87", "1.35", 62, "higher"),
      ],
      "Balance sheet is healthy. Near-zero net leverage (0.3× EBITDA) and 41× interest coverage sit comfortably above peers; the sub-1 current ratio is normal for Apple's working-capital model.",
    ),
  },
};

const JPM: EquityDetail = {
  ticker: "JPM",
  name: "JPMorgan Chase & Co.",
  exchange: "NYSE",
  gicsSector: "Financials",
  sizeBucket: "large",
  price: 268.91,
  priceChangePct: -0.42,
  priceSeries: makeSeries(23, 268.91, 0.12),
  marketCap: 748_000_000_000,
  peerGroup: {
    gicsSector: "Financials",
    sizeBucket: "large",
    label: "Large-Cap Financials",
    memberCount: 38,
  },
  lastUpdated: "2026-06-22",
  factors: {
    value: factor(
      "value",
      "Value",
      63,
      38,
      [
        // Financials use sector-specific value metrics (no EV/EBITDA, no P/FCF).
        sub("p_b", "P / B", "2.1×", "1.4×", 41, "lower"),
        sub("p_tbv", "P / TBV", "2.6×", "1.8×", 44, "lower"),
        sub("pe_ttm", "P/E (TTM)", "12.4×", "13.8×", 64, "lower"),
      ],
      "On bank-appropriate metrics, JPMorgan screens roughly fair to slightly cheap. Its 12.4× P/E is below the peer median, while price-to-book (2.1×) reflects a premium franchise.",
    ),
    quality: factor(
      "quality",
      "Quality",
      91,
      38,
      [
        // Financials Quality: ROE / ROTE / net margin instead of ROIC / gross margin.
        sub("roe", "Return on equity", "17.2%", "11.4%", 89, "higher"),
        sub("rote", "Return on tangible equity", "21.0%", "13.6%", 93, "higher"),
        sub("net_profit_margin", "Net profit margin", "32.5%", "24.1%", 88, "higher"),
        sub("revenue_stability", "Revenue stability", "High", "Medium", 86, "higher"),
      ],
      "JPMorgan is a top-tier operator. A 21.0% return on tangible equity and 32.5% net margin lead the large-cap bank group, with steady revenue through the cycle.",
    ),
    growth: factor(
      "growth",
      "Growth",
      58,
      38,
      [
        sub("revenue_growth_yoy", "Revenue growth (YoY)", "8.9%", "6.2%", 67, "higher"),
        sub("eps_growth_yoy", "EPS growth (YoY)", "7.4%", "6.8%", 55, "higher"),
        sub("fcf_growth_yoy", "FCF growth (YoY)", null, null, null, "higher"),
        sub("revenue_cagr_3yr", "Revenue CAGR (3yr)", "9.1%", "5.4%", 64, "higher"),
      ],
      "Top-line growth runs a little ahead of peers, with a 9.1% three-year revenue CAGR. Free-cash-flow growth is not a standard read for a bank and is omitted here.",
    ),
    momentum: factor(
      "momentum",
      "Momentum",
      52,
      38,
      [
        sub("return_12_1", "12–1 month return", "+15.6%", "+13.9%", 56, "higher"),
        sub("return_1m", "1-month return", "-1.2%", "+0.4%", 41, "higher"),
        sub("return_12_1_vs_sector", "Vs. sector", "+1.8pp", "0.0pp", 58, "higher"),
      ],
      "Price momentum is roughly in line with the sector — a solid twelve-month run that has cooled slightly over the past month.",
    ),
    financial_health: factor(
      "financial_health",
      "Financial Health",
      null,
      38,
      [
        // Standard FH metrics (net debt/EBITDA, coverage, current ratio) don't apply to banks.
        sub("net_debt_ebitda", "Net debt / EBITDA", null, null, null, "lower"),
        sub("interest_coverage", "Interest coverage", null, null, null, "higher"),
        sub("current_ratio", "Current ratio", null, null, null, "higher"),
      ],
      "Financial Health is not scored for banks: leverage, coverage and current-ratio metrics built for industrial balance sheets don't translate to a deposit-funded institution. Use regulatory capital (CET1) and liquidity ratios instead.",
    ),
  },
};

const HLIO: EquityDetail = {
  ticker: "HLIO",
  name: "Helios Technologies, Inc.",
  exchange: "NYSE",
  gicsSector: "Industrials",
  sizeBucket: "mid",
  price: 41.18,
  priceChangePct: 1.27,
  priceSeries: makeSeries(41, 41.18, -0.1),
  marketCap: 1_380_000_000,
  peerGroup: {
    gicsSector: "Industrials",
    sizeBucket: "mid",
    label: "Mid-Cap Industrials",
    memberCount: 29,
  },
  lastUpdated: "2026-06-22",
  factors: {
    value: factor(
      "value",
      "Value",
      71,
      29,
      [
        sub("pe_ttm", "P/E (TTM)", "16.1×", "20.4×", 73, "lower"),
        sub("ev_ebitda", "EV / EBITDA", "10.8×", "12.6×", 66, "lower"),
        sub("p_fcf", "P / FCF", "13.2×", "18.9×", 78, "lower"),
        sub("p_b", "P / B", "1.6×", "2.4×", 68, "lower"),
      ],
      "Helios looks cheap against mid-cap industrial peers across the board — a 16.1× P/E and 13.2× price-to-free-cash-flow both sit well below the group median.",
    ),
    quality: factor(
      "quality",
      "Quality",
      44,
      29,
      [
        sub("roic", "ROIC", "9.1%", "11.8%", 38, "higher"),
        sub("gross_margin", "Gross margin", "31.4%", "33.0%", 45, "higher"),
        sub("operating_margin", "Operating margin", "13.2%", "13.6%", 48, "higher"),
        sub("revenue_stability", "Revenue stability", "Medium", "Medium", 46, "higher"),
      ],
      "Quality is around the peer average. Margins are broadly in line with the group; a 9.1% ROIC is the softest reading, a little below the median.",
    ),
    growth: factor(
      "growth",
      "Growth",
      34,
      29,
      [
        // Thin coverage: only one of four growth inputs available → low-completeness warning.
        sub("revenue_growth_yoy", "Revenue growth (YoY)", "-2.4%", "4.1%", 34, "higher"),
        sub("eps_growth_yoy", "EPS growth (YoY)", null, null, null, "higher"),
        sub("fcf_growth_yoy", "FCF growth (YoY)", null, null, null, "higher"),
        sub("revenue_cagr_3yr", "Revenue CAGR (3yr)", null, null, null, "higher"),
      ],
      "Growth is hard to read: only revenue growth is currently available, and it shows a 2.4% decline. Earnings, cash-flow and three-year figures are missing — treat this score as low-confidence.",
    ),
    momentum: factor(
      "momentum",
      "Momentum",
      29,
      29,
      [
        sub("return_12_1", "12–1 month return", "-8.7%", "+6.4%", 24, "higher"),
        sub("return_1m", "1-month return", "+2.0%", "+0.9%", 57, "higher"),
        sub("return_12_1_vs_sector", "Vs. sector", "-15.1pp", "0.0pp", 21, "higher"),
      ],
      "Momentum is weak. The stock has lagged its sector by 15 points over the trailing year, though the past month has stabilised somewhat.",
    ),
    financial_health: factor(
      "financial_health",
      "Financial Health",
      55,
      29,
      [
        sub("net_debt_ebitda", "Net debt / EBITDA", "2.4×", "2.1×", 44, "lower"),
        sub("interest_coverage", "Interest coverage", "6.1×", "7.8×", 49, "higher"),
        sub("current_ratio", "Current ratio", "2.6", "2.0", 71, "higher"),
      ],
      "The balance sheet is adequate. Leverage at 2.4× EBITDA runs slightly above peers, offset by a comfortable 2.6 current ratio.",
    ),
  },
};

const BY_TICKER: Record<string, EquityDetail> = {
  AAPL,
  JPM,
  HLIO,
};

export const MOCK_TICKERS = Object.keys(BY_TICKER);

export function getEquity(ticker: string): EquityDetail | null {
  return BY_TICKER[ticker.toUpperCase()] ?? null;
}

// --- Mock price history (for the interactive chart) --------------------------
// Generates ~5 years of deterministic daily closes per ticker, anchored to end
// exactly at the current price. The /api/equities/[ticker]/prices route slices
// this by range — the same shape FMP's daily EOD history will return later.

const TRADING_DAYS_5Y = 1260;
const RANGE_DAYS: Record<PriceRange, number> = {
  "1M": 21,
  "6M": 126,
  "1Y": 252,
  "5Y": TRADING_DAYS_5Y,
};

function tradingDaysBack(endISO: string, count: number): string[] {
  const dates: string[] = [];
  const d = new Date(endISO + "T00:00:00Z");
  while (dates.length < count) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) dates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return dates.reverse();
}

function makeDailyHistory(
  seed: number,
  end: number,
  endISO: string,
): PricePoint[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const dates = tradingDaysBack(endISO, TRADING_DAYS_5Y);
  const mu = 0.0003; // mild upward drift
  const sigma = 0.016; // daily volatility
  const raw: number[] = [100];
  for (let i = 1; i < dates.length; i++) {
    // Box-Muller-ish normal from two uniforms
    const z = Math.sqrt(-2 * Math.log(rand() + 1e-9)) * Math.cos(2 * Math.PI * rand());
    raw.push(raw[i - 1] * Math.exp(mu + sigma * z));
  }
  // Anchor the path so the final close equals the current price exactly.
  const scale = end / raw[raw.length - 1];
  return dates.map((time, i) => ({
    time,
    value: Math.round(raw[i] * scale * 100) / 100,
  }));
}

const PRICE_HISTORY: Record<string, PricePoint[]> = {
  AAPL: makeDailyHistory(101, AAPL.price, AAPL.lastUpdated),
  JPM: makeDailyHistory(202, JPM.price, JPM.lastUpdated),
  HLIO: makeDailyHistory(303, HLIO.price, HLIO.lastUpdated),
};

export function getPriceHistory(
  ticker: string,
  range: PriceRange,
): PricePoint[] {
  const full = PRICE_HISTORY[ticker.toUpperCase()];
  if (!full) return [];
  const n = RANGE_DAYS[range] ?? RANGE_DAYS["6M"];
  return full.slice(Math.max(0, full.length - n));
}

export interface EquitySummary {
  ticker: string;
  name: string;
  gicsSector: string;
  peerLabel: string;
}

export function listEquities(): EquitySummary[] {
  return MOCK_TICKERS.map((t) => {
    const e = BY_TICKER[t];
    return {
      ticker: e.ticker,
      name: e.name,
      gicsSector: e.gicsSector,
      peerLabel: e.peerGroup.label,
    };
  });
}
