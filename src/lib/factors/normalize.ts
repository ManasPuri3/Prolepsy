/**
 * Percentile normalization within a peer pool.
 *
 * For each metric:
 *   1. Collect non-null values from all pool members
 *   2. Rank ascending: rank 0 = lowest, rank n-1 = highest
 *   3. Percentile = (rank / (n - 1)) * 100  (0 = worst, 100 = best for 'higher' metrics)
 *   4. Invert for 'betterIs: lower' metrics: 100 - percentile
 *   5. Pool size ≤ 1: assign 50 to all (no ranking possible)
 *   6. Null/invalid value → { percentile: null, available: false }
 */

import { METRIC_DEFINITIONS, type MetricKey } from "./definitions";

export type SubScore = {
  rawValue:   number | null;
  percentile: number | null;
  peerMedian: number | null; // median of valid peer values; null when pool has 0 valid members
  available:  boolean;
};

/**
 * Compute sub-scores for a single metric across all members of a peer pool.
 *
 * @param metric    The metric key (must exist in METRIC_DEFINITIONS)
 * @param rawValues Map of ticker → raw metric value (null = unavailable)
 * @returns         Map of ticker → SubScore
 */
export function normalizeMetric(
  metric: MetricKey,
  rawValues: Map<string, number | null>,
): Map<string, SubScore> {
  const def = METRIC_DEFINITIONS[metric];
  const result = new Map<string, SubScore>();

  // Separate tickers with valid (non-null, finite) values from unavailable ones
  const valid: { ticker: string; value: number }[] = [];
  const unavailable: { ticker: string; rawValue: number | null }[] = [];
  for (const [ticker, v] of rawValues) {
    if (v != null && isFinite(v)) {
      valid.push({ ticker, value: v });
    } else {
      unavailable.push({ ticker, rawValue: v ?? null });
    }
  }

  // No valid values — all tickers get null percentile, null peerMedian
  if (valid.length === 0) {
    for (const { ticker, rawValue } of unavailable) {
      result.set(ticker, { rawValue, percentile: null, peerMedian: null, available: false });
    }
    return result;
  }

  // Compute peer median from all valid raw values
  const sorted = [...valid].sort((a, b) => a.value - b.value);
  const mid = Math.floor(sorted.length / 2);
  const peerMedian =
    sorted.length % 2 === 0
      ? (sorted[mid - 1].value + sorted[mid].value) / 2
      : sorted[mid].value;

  // Add unavailable entries now that we know peerMedian
  for (const { ticker, rawValue } of unavailable) {
    result.set(ticker, { rawValue, percentile: null, peerMedian, available: false });
  }

  if (valid.length === 1) {
    // Single valid member — no cross-sectional ranking possible
    result.set(sorted[0].ticker, { rawValue: sorted[0].value, percentile: 50, peerMedian, available: true });
    return result;
  }

  const n = sorted.length;
  for (let rank = 0; rank < n; rank++) {
    const { ticker, value } = sorted[rank];
    let percentile = (rank / (n - 1)) * 100;
    if (def.betterIs === "lower") percentile = 100 - percentile;
    result.set(ticker, { rawValue: value, percentile, peerMedian, available: true });
  }

  return result;
}
