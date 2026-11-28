// Shares-validation window shared by scripts/seed-fundamentals.ts and its tests.

// Matches ttm.ts's MAX_QUARTERS (current + priorYear + threeYearAgo + one spare) — the only
// horizon this data feeds into scoring. validateSharesDiluted() checks only the newest this-many
// diluted-share periods: a real multi-year-old split looks identical to a scale bug against
// ancient history, but is invisible within a ~4-year lookback.
export const RECENT_QUARTERS_WINDOW = 16;

/**
 * Income periods older than the shares-validation window (or every period, when EDGAR has no
 * diluted-share facts at all). These always arrive with sharesDiluted = null — not because the
 * value is bad, but because it wasn't evaluated — so the importer keeps their stored
 * shares_diluted on upsert instead of overwriting it with that null.
 */
export function sharesPreservePeriods(
  periodEnds: Iterable<string>,
  sharesFactPeriods: Iterable<string>,
  window = RECENT_QUARTERS_WINDOW,
): Set<string> {
  const recent = [...sharesFactPeriods].sort((a, b) => b.localeCompare(a)).slice(0, window);
  const windowStart = recent.length > 0 ? recent[recent.length - 1] : null;
  return new Set([...periodEnds].filter((pe) => windowStart == null || pe < windowStart));
}
