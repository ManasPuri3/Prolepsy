/**
 * Rule-based valuation narrative.
 *
 * Generates 2–3 sentences per factor from score and sub-score data.
 * No LLM — fully deterministic template logic.
 *
 * Example output:
 *   "AAPL scores 32/100 on Value, placing it in the bottom third of
 *   Large-Cap Technology peers. The primary driver is its P/E of 28.4x
 *   against a peer median of 21.2x. EV/EBITDA of 21.1x also trails the
 *   peer group (median 15.8x). P/B and P/FCF are above average."
 */

import { METRIC_DEFINITIONS, type MetricKey } from "./definitions";
import type { SubScore } from "./normalize";
import type { FactorKey } from "./definitions";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type NarrativeInput = {
  ticker:     string;
  factorKey:  FactorKey;
  factorLabel: string;
  score:      number | null;
  completeness: number;
  peerN:      number;
  peerSector: string;
  peerSize:   string; // 'large' | 'mid' | 'small' | 'all'
  subScores:  Partial<Record<MetricKey, SubScore>>;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function scoreLabel(score: number): string {
  if (score >= 67) return "top third";
  if (score >= 34) return "middle third";
  return "bottom third";
}

function peerGroupLabel(peerSector: string, peerSize: string): string {
  if (peerSize === "all") return `${peerSector} peers`;
  const size = peerSize.charAt(0).toUpperCase() + peerSize.slice(1);
  return `${size}-Cap ${peerSector} peers`;
}

/** Format a raw metric value for human display. */
function fmtValue(metric: MetricKey, value: number): string {
  // Percentage metrics
  const pctMetrics: Set<MetricKey> = new Set([
    "gross_margin",
    "operating_margin",
    "net_profit_margin",
    "roic",
    "roe",
    "rote",
    "revenue_stability",
    "revenue_growth_yoy",
    "eps_growth_yoy",
    "fcf_growth_yoy",
    "revenue_cagr_3yr",
    "return_12_1",
    "return_3_1",
    "trend_consistency",
  ]);

  // Plain ratio — not a percentage, and a P/E-style "x" suffix would be misleading
  // for a risk-adjusted return. (current_ratio intentionally keeps its prior "x"
  // formatting here — unrelated to this migration, not changing it.)
  const plainMetrics: Set<MetricKey> = new Set(["momentum_risk_adjusted"]);

  if (pctMetrics.has(metric)) {
    return `${(value * 100).toFixed(1)}%`;
  }
  if (plainMetrics.has(metric)) {
    return value.toFixed(2);
  }

  // Ratio / multiple metrics
  return `${value.toFixed(1)}x`;
}

type RankedSubScore = {
  metric:    MetricKey;
  label:     string;
  sub:       SubScore;
  deviation: number; // |percentile - 50|
  direction: "above" | "below" | "at"; // relative to 50th percentile
};

function rankSubScores(
  subScores: Partial<Record<MetricKey, SubScore>>,
): RankedSubScore[] {
  const ranked: RankedSubScore[] = [];
  for (const [metric, sub] of Object.entries(subScores) as [MetricKey, SubScore][]) {
    if (!sub?.available || sub.percentile == null) continue;
    const deviation = Math.abs(sub.percentile - 50);
    const direction: RankedSubScore["direction"] =
      sub.percentile > 55 ? "above" : sub.percentile < 45 ? "below" : "at";
    ranked.push({
      metric,
      label: METRIC_DEFINITIONS[metric].label,
      sub,
      deviation,
      direction,
    });
  }
  return ranked.sort((a, b) => b.deviation - a.deviation);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Generate a 2–3 sentence factor narrative for a single ticker and factor.
 * Returns null when the score is null (insufficient data).
 */
export function generateNarrative(input: NarrativeInput): string | null {
  const { ticker, factorLabel, score, completeness, peerN, peerSector, peerSize, subScores } = input;

  if (score == null || completeness === 0) return null;

  const pgLabel = peerGroupLabel(peerSector, peerSize);
  const sLabel  = scoreLabel(score);
  const roundedScore = Math.round(score);

  // Sentence 1: overview
  let narrative = `${ticker} scores ${roundedScore}/100 on ${factorLabel}, placing it in the ${sLabel} of ${pgLabel} (n=${peerN}).`;

  const ranked = rankSubScores(subScores);
  if (ranked.length === 0) {
    return `${narrative} Insufficient sub-metric data to identify primary drivers.`;
  }

  // Sentence 2: primary driver
  const primary = ranked[0];
  if (primary.sub.rawValue != null) {
    const rawFmt  = fmtValue(primary.metric, primary.sub.rawValue);
    const medFmt  = primary.sub.peerMedian != null
      ? ` against a peer median of ${fmtValue(primary.metric, primary.sub.peerMedian)}`
      : "";
    const verb = primary.direction === "above" ? "leads" : "trails";
    narrative += ` The primary driver is its ${primary.label} of ${rawFmt}${medFmt !== "" ? medFmt + "." : `, which ${verb} the peer group.`}`;
  } else {
    const dirLabel = primary.direction === "above" ? "above average" : "below average";
    narrative += ` The primary driver is ${primary.label}, which is ${dirLabel} (${Math.round(primary.sub.percentile!)}th percentile).`;
  }

  // Sentence 3: secondary driver or trailing note
  if (ranked.length >= 2) {
    const secondary = ranked[1];
    if (secondary.deviation >= 5) {
      // Mention secondary driver
      if (secondary.sub.rawValue != null) {
        const rawFmt = fmtValue(secondary.metric, secondary.sub.rawValue);
        const medFmt = secondary.sub.peerMedian != null
          ? ` (peer median ${fmtValue(secondary.metric, secondary.sub.peerMedian)})`
          : "";
        const verb = secondary.direction === "above" ? "leads" : secondary.direction === "below" ? "trails" : "is near";
        narrative += ` ${secondary.label} of ${rawFmt}${medFmt} also ${verb} the peer group.`;
      }
    }
  }

  // Append summary of remaining sub-scores at average (saves space by grouping them)
  const averageMetrics = ranked.slice(2).filter((r) => r.deviation < 15);
  if (averageMetrics.length >= 2) {
    const labels = averageMetrics.map((r) => r.label).join(", ");
    narrative += ` ${labels} are near peer average.`;
  }

  return narrative;
}
