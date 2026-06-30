/**
 * Factor score aggregation.
 *
 * score        = weighted mean of available sub-metric percentiles
 *                (FACTOR_DEFINITIONS[factor].weights; metrics without an entry default
 *                to weight 1 — i.e. an unweighted factor reduces to a plain mean)
 * completeness = available_sub_metrics / defined_sub_metrics_for_this_sector
 *
 * No minimum completeness floor — the value is surfaced directly in the UI.
 * A factor with completeness 0 has no valid sub-metrics; score is null.
 */

import { FACTOR_DEFINITIONS, metricsForFactor, type FactorKey, type MetricKey } from "./definitions";
import { normalizeMetric, type SubScore } from "./normalize";
import type { RawMetrics } from "./raw-metrics";

export type FactorResult = {
  factor:       FactorKey;
  score:        number | null; // 0–100 percentile, null when completeness is 0
  completeness: number;        // 0–1 fraction of defined sub-metrics with valid data
  peerN:        number;
  subScores:    Record<MetricKey, SubScore>;
};

/**
 * Compute factor scores for all members of a single peer pool.
 *
 * @param factor          Which factor to compute
 * @param gicsSectorCode  Sector code for override resolution (null → use defaults)
 * @param poolMetrics     Map of ticker → RawMetrics for all pool members
 * @returns               Map of ticker → FactorResult
 */
export function computeFactorScores(
  factor: FactorKey,
  gicsSectorCode: string | number | null,
  poolMetrics: Map<string, RawMetrics>,
): Map<string, FactorResult> {
  const metrics = metricsForFactor(factor, gicsSectorCode);
  const peerN = poolMetrics.size;
  const result = new Map<string, FactorResult>();

  // If no metrics defined for this sector (e.g. financial_health for banks), return null scores
  if (metrics.length === 0) {
    for (const ticker of poolMetrics.keys()) {
      result.set(ticker, {
        factor,
        score: null,
        completeness: 0,
        peerN,
        subScores: {} as Record<MetricKey, SubScore>,
      });
    }
    return result;
  }

  // Normalize each metric independently across the pool
  const normalizedByMetric = new Map<MetricKey, Map<string, SubScore>>();
  for (const metric of metrics) {
    const rawValues = new Map<string, number | null>(
      [...poolMetrics.entries()].map(([ticker, rm]) => [ticker, rm[metric]]),
    );
    normalizedByMetric.set(metric, normalizeMetric(metric, rawValues));
  }

  // Not every factor's literal type has a `weights` property (only momentum does) —
  // cast through `unknown` to read it generically; missing entries default to weight 1 below.
  const weights = (FACTOR_DEFINITIONS[factor] as unknown as {
    weights?: Partial<Record<MetricKey, number>>;
  }).weights;

  // Aggregate to factor score per ticker
  for (const ticker of poolMetrics.keys()) {
    const subScores: Partial<Record<MetricKey, SubScore>> = {};
    let weightedSum = 0;
    let weightTotal = 0;
    let availableCount = 0;

    for (const metric of metrics) {
      const sub = normalizedByMetric.get(metric)!.get(ticker)!;
      subScores[metric] = sub;
      if (sub.available && sub.percentile != null) {
        const w = weights?.[metric] ?? 1;
        weightedSum += sub.percentile * w;
        weightTotal += w;
        availableCount++;
      }
    }

    const completeness = availableCount / metrics.length;
    const score = weightTotal > 0 ? weightedSum / weightTotal : null;

    result.set(ticker, {
      factor,
      score,
      completeness,
      peerN,
      subScores: subScores as Record<MetricKey, SubScore>,
    });
  }

  return result;
}

/**
 * Compute all five factor scores for a single peer pool.
 * Returns a nested map: ticker → factor → FactorResult
 */
export function computeAllFactors(
  gicsSectorCode: string | number | null,
  poolMetrics: Map<string, RawMetrics>,
): Map<string, Map<FactorKey, FactorResult>> {
  const factors = Object.keys(FACTOR_DEFINITIONS) as FactorKey[];
  const byTicker = new Map<string, Map<FactorKey, FactorResult>>();

  // Initialize inner maps
  for (const ticker of poolMetrics.keys()) {
    byTicker.set(ticker, new Map());
  }

  for (const factor of factors) {
    const factorMap = computeFactorScores(factor, gicsSectorCode, poolMetrics);
    for (const [ticker, result] of factorMap) {
      byTicker.get(ticker)!.set(factor, result);
    }
  }

  return byTicker;
}
