export const SIZE_BUCKETS = {
  large: { min: 10_000_000_000, max: Infinity },
  mid:   { min: 2_000_000_000,  max: 10_000_000_000 },
  small: { min: 0,              max: 2_000_000_000 },
} as const;

export type SizeBucket = keyof typeof SIZE_BUCKETS;

export const MIN_PEER_GROUP_SIZE = 10;

export function marketCapToSizeBucket(marketCap: number): SizeBucket {
  if (marketCap >= SIZE_BUCKETS.large.min) return "large";
  if (marketCap >= SIZE_BUCKETS.mid.min) return "mid";
  return "small";
}

type Candidate = {
  ticker: string;
  gicsSector: string | null;
  sizeBucket: string | null;
};

/**
 * Resolve the peer pool for a given (sector, sizeBucket) pair.
 *
 * Two levels only — no intermediate cascade:
 *   1. Exact (sector × size) — preferred
 *   2. Sector-only (all sizes) — when exact pool has < MIN_PEER_GROUP_SIZE members
 *
 * usedSize: the size dimension that was actually used ('large'|'mid'|'small'|'all').
 * Stored in factor_scores so the UI can show which peer group applied.
 */
export function resolvePeerPool(
  candidates: Candidate[],
  sector: string,
  size: SizeBucket,
): { pool: string[]; usedSize: SizeBucket | "all" } {
  const exact = candidates.filter(
    (c) => c.gicsSector === sector && c.sizeBucket === size,
  );
  if (exact.length >= MIN_PEER_GROUP_SIZE) {
    return { pool: exact.map((c) => c.ticker), usedSize: size };
  }

  const sectorAll = candidates.filter((c) => c.gicsSector === sector);
  return { pool: sectorAll.map((c) => c.ticker), usedSize: "all" };
}
