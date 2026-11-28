/**
 * retention.ts — bounded history for the two tables the daily batch appends to.
 *
 * scripts/compute-scores.ts writes ~1,500 tickers × 5 factors into factor_scores and one
 * price-snapshot row per ticker into prices every day. Every reader in the app only uses the
 * latest snapshot (latest computed_date / latest close per ticker — see src/lib/equity-data.ts
 * and src/lib/factors/ttm.ts), so older rows are never read but were never deleted either.
 * That unbounded append was the bulk of the database's size.
 *
 * pruneHistory() deletes rows older than RETENTION_DAYS, one date at a time (short statements,
 * row locks only — reads are never blocked), and never deletes a ticker's most recent row for a
 * factor / its most recent price. That guard preserves existing behavior: a ticker whose Yahoo
 * fetch keeps failing still shows its last-known scores on its detail page, exactly as before.
 *
 * Note: DELETE frees space for reuse by future inserts but does not shrink files on disk —
 * reclaiming the space already used needs a one-time VACUUM FULL (scripts/prune-history.ts).
 */

import type { Sql } from "postgres";

export const RETENTION_DAYS = 7;

export type PruneSummary = {
  cutoff:              string; // rows dated strictly before this are eligible
  factorScoresDeleted: number;
  pricesDeleted:       number;
};

export function retentionCutoff(today: string, retentionDays = RETENTION_DAYS): string {
  const d = new Date(`${today}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${today}`);
  d.setUTCDate(d.getUTCDate() - retentionDays);
  return d.toISOString().slice(0, 10);
}

/** Rows that pruneHistory() would delete for the given cutoff (read-only). */
export async function countPrunable(sql: Sql, cutoff: string): Promise<{ factorScores: number; prices: number }> {
  const [fs] = await sql<{ n: string }[]>`
    SELECT count(*)::text AS n FROM factor_scores fs
    WHERE fs.computed_date < ${cutoff}::date
      AND EXISTS (
        SELECT 1 FROM factor_scores newer
        WHERE newer.ticker = fs.ticker
          AND newer.factor = fs.factor
          AND newer.computed_date > fs.computed_date
      )`;
  const [pr] = await sql<{ n: string }[]>`
    SELECT count(*)::text AS n FROM prices p
    WHERE p.date < ${cutoff}::date
      AND EXISTS (
        SELECT 1 FROM prices newer
        WHERE newer.ticker = p.ticker AND newer.date > p.date
      )`;
  return { factorScores: Number(fs.n), prices: Number(pr.n) };
}

export async function pruneHistory(
  sql: Sql,
  today: string,
  opts: {
    retentionDays?: number;
    lockTimeoutMs?: number;
    log?: (msg: string) => void;
    /** Awaited before each per-date DELETE — e.g. to throttle on WAL size during a backlog cleanup. */
    beforeEachDate?: () => Promise<void>;
  } = {},
): Promise<PruneSummary> {
  const cutoff = retentionCutoff(today, opts.retentionDays);
  const log = opts.log ?? (() => {});

  // Each DELETE runs in its own short transaction. With lockTimeoutMs set, a DELETE that can't
  // get its row locks in time fails (and aborts the run) instead of queueing indefinitely.
  // SET LOCAL is transaction-scoped, so it is safe through Supabase's transaction pooler.
  const exec = async (run: (q: Sql) => Promise<{ count: number }>): Promise<number> => {
    if (opts.lockTimeoutMs == null) return (await run(sql)).count;
    return sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '${Math.floor(opts.lockTimeoutMs!)}ms'`);
      return (await run(tx as unknown as Sql)).count;
    });
  };

  // ── factor_scores: one statement per old computed_date ────────────────────
  const scoreDates = await sql<{ d: string }[]>`
    SELECT DISTINCT computed_date::text AS d FROM factor_scores
    WHERE computed_date < ${cutoff}::date ORDER BY 1`;
  let factorScoresDeleted = 0;
  for (const { d } of scoreDates) {
    await opts.beforeEachDate?.();
    factorScoresDeleted += await exec((q) => q`
      DELETE FROM factor_scores fs
      WHERE fs.computed_date = ${d}::date
        AND EXISTS (
          SELECT 1 FROM factor_scores newer
          WHERE newer.ticker = fs.ticker
            AND newer.factor = fs.factor
            AND newer.computed_date > fs.computed_date
        )`);
  }
  log(`factor_scores: ${factorScoresDeleted} rows deleted across ${scoreDates.length} dates before ${cutoff}`);

  // ── prices: one statement per old date ────────────────────────────────────
  const priceDates = await sql<{ d: string }[]>`
    SELECT DISTINCT date::text AS d FROM prices
    WHERE date < ${cutoff}::date ORDER BY 1`;
  let pricesDeleted = 0;
  for (const { d } of priceDates) {
    await opts.beforeEachDate?.();
    pricesDeleted += await exec((q) => q`
      DELETE FROM prices p
      WHERE p.date = ${d}::date
        AND EXISTS (
          SELECT 1 FROM prices newer
          WHERE newer.ticker = p.ticker AND newer.date > p.date
        )`);
  }
  log(`prices:        ${pricesDeleted} rows deleted across ${priceDates.length} dates before ${cutoff}`);

  return { cutoff, factorScoresDeleted, pricesDeleted };
}
