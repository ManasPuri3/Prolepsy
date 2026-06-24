// Shared types for the Prolepsy equity research tool.
// This is the contract the eventual /api/equities/[ticker] route will satisfy,
// so the mock data layer is a drop-in replacement target (CLAUDE.md Phase 2 → 4).

export type FactorKey =
  | "value"
  | "quality"
  | "growth"
  | "momentum"
  | "financial_health";

export type SizeBucket = "large" | "mid" | "small";

export type PriceRange = "1M" | "6M" | "1Y" | "5Y";

export interface PricePoint {
  /** ISO date, "YYYY-MM-DD". */
  time: string;
  value: number;
}

export interface SubScore {
  metricKey: string;
  label: string;
  /** Raw numeric value; null when the metric is unavailable for this company. */
  rawValue: number | null;
  /** Pre-formatted raw value for display (e.g. "31.2×", "44.3%"). */
  rawDisplay: string | null;
  /** Peer-group median of the raw metric. */
  peerMedian: number | null;
  peerMedianDisplay: string | null;
  /** Direction-adjusted percentile, 0–100 (100 = best within peer group). null when unavailable. */
  percentile: number | null;
  available: boolean;
  betterIs: "higher" | "lower";
}

export interface FactorScore {
  factor: FactorKey;
  label: string;
  /** 0–100 peer percentile. null = insufficient data to score. */
  score: number | null;
  /** 0–1 fraction of this sector's defined sub-metrics that were available. */
  completeness: number;
  /** Number of peers the percentile was computed against. */
  peerN: number;
  subScores: SubScore[];
  /** Deterministic, rule-based explanation (no LLM). */
  narrative: string;
}

export interface PeerGroup {
  gicsSector: string;
  sizeBucket: SizeBucket | "all";
  /** Human label, e.g. "Large-Cap Information Technology". */
  label: string;
  memberCount: number;
}

export interface EquityDetail {
  ticker: string;
  name: string;
  exchange: string;
  gicsSector: string;
  sizeBucket: SizeBucket;
  price: number;
  /** Latest session change, percent. Header context only — not a factor. */
  priceChangePct: number;
  /** Trailing ~1Y weekly closes (oldest → newest), for the header sparkline. */
  priceSeries: number[];
  marketCap: number;
  peerGroup: PeerGroup;
  /** ISO date the scores were last computed. */
  lastUpdated: string;
  factors: Record<FactorKey, FactorScore>;
}
