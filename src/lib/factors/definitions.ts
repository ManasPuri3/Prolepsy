export const FACTOR_VERSION = "1.0.0";

// GICS sector code '40' = Financials, '60' = Real Estate
export const FACTOR_DEFINITIONS = {
  value: {
    label: "Value",
    defaultMetrics: ["pe_ttm", "ev_ebitda", "p_fcf", "p_b"] as const,
    sectorOverrides: {
      "40": ["p_b", "p_tbv", "pe_ttm"] as const,
      "60": ["p_b", "pe_ttm", "p_fcf"] as const,
    },
  },
  quality: {
    label: "Quality",
    defaultMetrics: ["roic", "gross_margin", "operating_margin", "revenue_stability"] as const,
    sectorOverrides: {
      "40": ["roe", "rote", "net_profit_margin", "revenue_stability"] as const,
    },
  },
  growth: {
    label: "Growth",
    defaultMetrics: ["revenue_growth_yoy", "eps_growth_yoy", "fcf_growth_yoy", "revenue_cagr_3yr"] as const,
    sectorOverrides: {},
  },
  momentum: {
    label: "Momentum",
    defaultMetrics: ["return_12_1", "return_1m", "return_12_1_vs_sector"] as const,
    sectorOverrides: {},
  },
  financial_health: {
    label: "Financial Health",
    defaultMetrics: ["net_debt_ebitda", "interest_coverage", "current_ratio"] as const,
    sectorOverrides: {
      "40": [] as const,
      "60": ["net_debt_ebitda", "interest_coverage"] as const,
    },
  },
} as const;

export const METRIC_DEFINITIONS = {
  pe_ttm:                { label: "P/E (TTM)",             betterIs: "lower",  excludeIfNonPositive: ["net_income_ttm"] },
  ev_ebitda:             { label: "EV/EBITDA",             betterIs: "lower",  excludeIfNonPositive: ["ebitda_ttm"] },
  p_fcf:                 { label: "P/FCF",                 betterIs: "lower",  excludeIfNonPositive: ["fcf_ttm"] },
  p_b:                   { label: "P/B",                   betterIs: "lower",  excludeIfNonPositive: [] },
  p_tbv:                 { label: "P/TBV",                 betterIs: "lower",  excludeIfNonPositive: ["tangible_book_value"] },
  roic:                  { label: "ROIC",                  betterIs: "higher", excludeIfNonPositive: ["invested_capital"] },
  gross_margin:          { label: "Gross Margin",          betterIs: "higher", excludeIfNonPositive: ["revenue_ttm"] },
  operating_margin:      { label: "Operating Margin",      betterIs: "higher", excludeIfNonPositive: ["revenue_ttm"] },
  revenue_stability:     { label: "Revenue Stability",     betterIs: "higher", excludeIfNonPositive: [] },
  roe:                   { label: "ROE",                   betterIs: "higher", excludeIfNonPositive: ["total_equity"] },
  rote:                  { label: "ROTE",                  betterIs: "higher", excludeIfNonPositive: ["tangible_equity"] },
  net_profit_margin:     { label: "Net Profit Margin",     betterIs: "higher", excludeIfNonPositive: ["revenue_ttm"] },
  revenue_growth_yoy:    { label: "Revenue Growth (YoY)", betterIs: "higher", excludeIfNonPositive: [] },
  eps_growth_yoy:        { label: "EPS Growth (YoY)",     betterIs: "higher", excludeIfNonPositive: [] },
  fcf_growth_yoy:        { label: "FCF Growth (YoY)",     betterIs: "higher", excludeIfNonPositive: [] },
  revenue_cagr_3yr:      { label: "Revenue CAGR (3yr)",   betterIs: "higher", excludeIfNonPositive: [] },
  return_12_1:           { label: "12-1 Mo Return",       betterIs: "higher", excludeIfNonPositive: [] },
  return_1m:             { label: "1-Month Return",        betterIs: "higher", excludeIfNonPositive: [] },
  return_12_1_vs_sector: { label: "Sector-Relative Mo.",  betterIs: "higher", excludeIfNonPositive: [] },
  net_debt_ebitda:       { label: "Net Debt / EBITDA",    betterIs: "lower",  excludeIfNonPositive: ["ebitda_ttm"] },
  interest_coverage:     { label: "Interest Coverage",    betterIs: "higher", excludeIfNonPositive: ["interest_expense_ttm"] },
  current_ratio:         { label: "Current Ratio",        betterIs: "higher", excludeIfNonPositive: ["current_liabilities"] },
} as const;

export type FactorKey = keyof typeof FACTOR_DEFINITIONS;
export type MetricKey = keyof typeof METRIC_DEFINITIONS;

/**
 * Returns the active metric list for a given factor and GICS sector code.
 * Falls back to defaultMetrics when no sector override is defined.
 */
export function metricsForFactor(
  factor: FactorKey,
  gicsSectorCode: string | number | null,
): readonly MetricKey[] {
  const def = FACTOR_DEFINITIONS[factor];
  const code = gicsSectorCode != null ? String(gicsSectorCode) : null;
  if (code && code in def.sectorOverrides) {
    return (def.sectorOverrides as Record<string, readonly MetricKey[]>)[code]!;
  }
  return def.defaultMetrics as unknown as readonly MetricKey[];
}
