# Supabase database space: cleanup plan

**Status:** completed 2026-11-28. The database went from 1,123.9 MB to 328.8 MB. 1,018,605 `factor_scores`
and 451,087 `prices` rows were deleted after a backup that was verified by a local restore (per-date
hashes identical to production). Site data was unchanged before and after. The backup is kept outside
the repo, on the maintainer's machine.
**Deadline:** Fair Use restrictions begin 2026-12-17 if usage is still above 1.1 GB.
**Target:** stay well under the 500 MB Free-plan quota for the long term.

## Cause (traced from code; production sizes not yet measured)

`scripts/compute-scores.ts` runs every day via `.github/workflows/compute-scores.yml` (scheduled
since 2026-06-30). Each run **appends** a full snapshot and nothing ever deletes old ones:

| Table | Written per daily run | Read by the app |
|---|---|---|
| `factor_scores` | ~1,500 tickers × 5 factors ≈ 7,500 rows, each with a `sub_scores` JSONB (`compute-scores.ts` upsertScores, keyed on ticker+date+factor) | Only the latest `computed_date` (`src/lib/equity-data.ts` getEquityDetail / getScreener / getMarketRankings) |
| `prices` | ~1,500 rows, plus a legacy 2-year Tiingo backfill from the deleted `scripts/seed-prices.ts` (removed in a21bb18) | Only the latest close per ticker (`equity-data.ts` getScreener, `src/lib/factors/ttm.ts`) |

The writes are idempotent upserts, so retries and re-runs do **not** duplicate rows. The growth comes
from unbounded history: data that is kept but never read. The fundamentals tables are also upserts,
keyed per quarter, and are not a growth source.

**Size estimate.** Bytes per row were measured on a local Postgres with production-shaped rows:
`factor_scores` ≈ 600 B/row including its 3 indexes, and `prices` ≈ 140 B/row including its 2 indexes.

| | Rows (est.) | Size (est.) |
|---|---|---|
| `factor_scores`, ~150 days × 7,500 | ~1.1 M | **~650–700 MB** |
| `prices`, ~750k legacy backfill (if it completed) + ~225k daily | ~1.0 M | **~140 MB** |
| Fundamentals + Supabase internal schemas + dead-tuple bloat | — | remainder |

This adds up to roughly the 1.12 GB that was reported. **These are estimates.** Step 1 below measures
the real numbers before anything is deleted.

## Fix already made in code (local, not yet deployed)

- `src/lib/db/retention.ts` exports `pruneHistory()`. It deletes `factor_scores` and `prices` rows older
  than **7 days**, one date per statement. It always keeps each ticker's newest row, so a ticker whose
  Yahoo fetch keeps failing still shows its last-known values, exactly as before.
- `scripts/compute-scores.ts` calls it after the day's upserts succeed. Steady state is about
  8 days × 7,500 score rows ≈ **~35–40 MB**, and stays flat.
- `scripts/prune-history.ts` is a report and cleanup tool. By default it is **read-only**.

**Important:** merging this to `main` means the next 21:30 UTC run deletes the backlog automatically,
but without `VACUUM FULL`. Rows deleted that way become reusable space, but the reported database size
**does not shrink** until step 3 runs.

## Steps (each needs your go-ahead)

1. **Measure (read-only).** Run `npx tsx scripts/prune-history.ts` with the production `DATABASE_URL`
   available locally in `.env.local`, which is gitignored; use the pooler URL. It prints the database
   size, the largest tables and indexes across all schemas, the date span of history, and the exact
   row counts that would be deleted. **It changes nothing.** If the biggest consumer turns out to be
   something else (for example a Supabase internal schema), stop and revise this plan.
2. **Back up, then delete the backlog.** `npx tsx scripts/prune-history.ts --apply --backup-dir=<dir>`
   - Refuses to start between 20:45 and 23:59 UTC, which overlaps the daily job. Before running, also
     confirm no `compute-scores` run is in progress (`gh run list --workflow compute-scores.yml`).
   - Exports `factor_scores` and `prices` in full to gzip CSV plus `manifest.json`. It then re-reads
     the files and checks row counts, checksum sums and date ranges against the database. Any
     mismatch, or the table changing during the copy, aborts before anything is deleted. To restore,
     use `COPY <table> (<cols>) FROM STDIN (FORMAT csv)` with the column order in the manifest.
   - Each `DELETE` runs with a 5 s `lock_timeout`. Afterward, a fingerprint of everything the site
     reads (latest-date scores, each ticker's latest scores, latest closes) must be unchanged, or the
     run aborts.
   - Affects: about 1.1 M `factor_scores` rows and about 1 M `prices` rows dated before
     (today − 7 days). It never touches a ticker's newest row, the fundamentals, or `securities`.
   - Locking: each `DELETE` takes row locks on old dates only. Site reads are never blocked. It runs
     as ~150 + ~900 short statements and should take about a minute. Avoid 21:15–21:45 UTC, when the
     daily job runs.
   - Reversibility: **deleted history cannot be restored** except from a Supabase backup. The Free
     plan has no point-in-time recovery, so treat this as permanent. Nothing in the app reads these rows.
3. **Reclaim disk.** Add `--vacuum-full` to the step 2 command. The dry run prints the free disk needed.
   It runs on a verified single session (the session pooler, port 5432) with `lock_timeout` 5 s and
   `statement_timeout` 5 min.
   - `VACUUM FULL` rewrites `factor_scores` and `prices` and returns the freed space to the OS.
   - Locking: it takes an **ACCESS EXCLUSIVE** lock on each table while rewriting it, which should be
     seconds at ~40 MB. Screener and detail-page requests **wait** during that window; they do not
     error unless they time out. This is the only downtime-like risk. Run it at a quiet hour.
   - It needs temporary free space equal to the *new* table size (tens of MB), which is fine.
   - Expected result: about **750–850 MB reclaimed**, so the database lands roughly in the 150–300 MB
     range. Step 1's numbers will tighten this.
4. **Deploy.** Merge the code change to `main` so the daily job keeps history bounded. Order relative
   to steps 2–3 doesn't matter, but steps 2–3 must happen before 2026-12-17.
5. **Verify.** Re-run step 1, and check that the Supabase dashboard's database size drops below 500 MB.
   It can lag by up to a day.

## Optional, not proposed now

- `prices_ticker_date_idx` duplicates the `prices` primary key exactly (`ticker, date`), and
  `fs_ticker_factor_date_idx` is not used by any query in the app. Once the tables are pruned, both
  are only a few MB, which isn't worth a production migration today.
