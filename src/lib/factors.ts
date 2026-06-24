import type { FactorKey } from "./types";

// Canonical factor order (drives the radar axes and the score-bar list).
export const FACTOR_ORDER: FactorKey[] = [
  "value",
  "quality",
  "growth",
  "momentum",
  "financial_health",
];

export interface FactorMeta {
  key: FactorKey;
  label: string;
  /** Short label for the radar axis tip where space is tight. */
  short: string;
  /** CSS custom property for the factor hue (data viz). */
  colorVar: string;
  /** Darker, text-contrast variant of the hue (AA on white). */
  deepVar: string;
  /** One-line plain description of what the factor measures. */
  blurb: string;
}

export const FACTOR_META: Record<FactorKey, FactorMeta> = {
  value: {
    key: "value",
    label: "Value",
    short: "Value",
    colorVar: "var(--f-value)",
    deepVar: "var(--f-value-deep)",
    blurb: "How cheap the company is versus peers, by earnings, cash flow and assets.",
  },
  quality: {
    key: "quality",
    label: "Quality",
    short: "Quality",
    colorVar: "var(--f-quality)",
    deepVar: "var(--f-quality-deep)",
    blurb: "Profitability and consistency of the underlying business.",
  },
  growth: {
    key: "growth",
    label: "Growth",
    short: "Growth",
    colorVar: "var(--f-growth)",
    deepVar: "var(--f-growth-deep)",
    blurb: "Pace of revenue, earnings and cash-flow expansion.",
  },
  momentum: {
    key: "momentum",
    label: "Momentum",
    short: "Mom.",
    colorVar: "var(--f-momentum)",
    deepVar: "var(--f-momentum-deep)",
    blurb: "Recent price trend, outright and relative to the sector.",
  },
  financial_health: {
    key: "financial_health",
    label: "Financial Health",
    short: "Health",
    colorVar: "var(--f-health)",
    deepVar: "var(--f-health-deep)",
    blurb: "Balance-sheet strength: leverage, coverage and liquidity.",
  },
};

/** Score → ordinal band. Scores are percentile ranks, not precise measures. */
export function scoreBand(score: number | null): {
  label: string;
  tone: "weak" | "below" | "mid" | "above" | "strong";
} {
  if (score === null) return { label: "Insufficient data", tone: "mid" };
  if (score >= 80) return { label: "Top of peer group", tone: "strong" };
  if (score >= 60) return { label: "Above peer average", tone: "above" };
  if (score >= 40) return { label: "Around peer average", tone: "mid" };
  if (score >= 20) return { label: "Below peer average", tone: "below" };
  return { label: "Bottom of peer group", tone: "weak" };
}
