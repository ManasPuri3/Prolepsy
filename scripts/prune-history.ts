/**
 * prune-history.ts — database size report + one-time history cleanup.
 *
 *   npx tsx scripts/prune-history.ts
 *        READ-ONLY: connection identity, size report, dry-run counts, VACUUM FULL space estimate.
 *
 *   npx tsx scripts/prune-history.ts --apply --backup-dir=<dir> [--vacuum-full]
 *        1. Refuses unless today's compute-scores run has finished and it is before 21:00 UTC.
 *        2. Backs up factor_scores + prices in full (gzip CSV + manifest) from one consistent
 *           snapshot, then re-reads the files and checks row counts and checksums against the DB.
 *           Any mismatch aborts before a single row is deleted.
 *        3. Deletes rows older than RETENTION_DAYS (each ticker's newest row always kept), one date
 *           per short transaction with a 5 s lock_timeout.
 *        4. With --vacuum-full: VACUUM FULL each table over a verified single session (Supabase
 *           session pooler, port 5432) with lock_timeout 5 s / statement_timeout 5 min. The rewrite
 *           holds an ACCESS EXCLUSIVE lock (seconds once pruned) — site reads of that table wait.
 *
 * The daily compute-scores.ts run applies the same retention automatically. See
 * docs/db-space-cleanup-plan.md. Never prints the connection string.
 */

import { createGunzip, createGzip } from "zlib";
import { createReadStream, createWriteStream, mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { createInterface } from "readline";
import { pipeline } from "stream/promises";
import postgres from "postgres";
import { sql } from "@/lib/db/client";
import { countPrunable, pruneHistory, retentionCutoff, RETENTION_DAYS } from "@/lib/db/retention";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const opt = (name: string) => argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

const APPLY       = flag("--apply");
const VACUUM_FULL = flag("--vacuum-full");
const BACKUP_ONLY = flag("--backup-only"); // with --apply: take + verify the backup, then stop
const BACKUP_DIR  = opt("--backup-dir");
const LOCK_TIMEOUT_MS = 5_000;
const VACUUM_STATEMENT_TIMEOUT = "5min";
const TODAY = new Date().toISOString().slice(0, 10);

const mb = (bytes: string | number) => `${(Number(bytes) / 1024 / 1024).toFixed(1)} MB`;
function fail(msg: string): never { throw new Error(`ABORTED: ${msg}`); }

// Tables + explicit column order (backup CSV layout) + the numeric column used as checksum.
const TABLES = [
  { name: "factor_scores", cols: ["ticker", "computed_date", "factor", "score", "completeness", "peer_sector", "peer_size", "peer_n", "sub_scores"], sumCol: "score", dateCol: "computed_date" },
  { name: "prices",        cols: ["ticker", "date", "open", "high", "low", "close", "adj_close", "volume"],                                          sumCol: "close", dateCol: "date" },
] as const;

// ── Identity ────────────────────────────────────────────────────────────────
async function identity() {
  const url = new URL(process.env.DATABASE_URL!.trim());
  const [r] = await sql<{ db: string; version: string; tables: string; securities: string; active: string }[]>`
    SELECT current_database() AS db, split_part(version(), ' ', 2) AS version,
           (SELECT string_agg(table_name, ',' ORDER BY table_name) FROM information_schema.tables
             WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS tables,
           (SELECT count(*) FROM securities)::text AS securities,
           (SELECT count(*) FROM securities WHERE is_active)::text AS active`;
  console.log(`Connection: host=${url.hostname} port=${url.port || "5432"} db=${r.db} (Postgres ${r.version})`);
  console.log(`  public tables: ${r.tables}`);
  console.log(`  securities: ${r.securities} (${r.active} active)`);
  for (const t of ["securities", "factor_scores", "prices", "income_statements", "balance_sheets", "cash_flow_statements"]) {
    if (!r.tables.split(",").includes(t)) fail(`table ${t} not found — this does not look like the Prolepsy database`);
  }
  return url;
}

// ── Size report ─────────────────────────────────────────────────────────────
async function report(title: string): Promise<number> {
  console.log(`\n── ${title} ──`);
  const [db] = await sql<{ size: string }[]>`SELECT pg_database_size(current_database())::text AS size`;
  console.log(`Database size: ${mb(db.size)}`);

  const schemas = await sql<{ schema: string; size: string }[]>`
    SELECT n.nspname AS schema, sum(pg_total_relation_size(c.oid))::text AS size
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'm')
    GROUP BY 1 ORDER BY sum(pg_total_relation_size(c.oid)) DESC LIMIT 10`;
  console.log("\nBy schema (tables + indexes + toast):");
  for (const s of schemas) console.log(`  ${s.schema.padEnd(24)} ${mb(s.size).padStart(10)}`);

  const tables = await sql<{ name: string; total: string; heap: string; idx: string; rows: string; dead: string }[]>`
    SELECT n.nspname || '.' || c.relname AS name,
           pg_total_relation_size(c.oid)::text AS total,
           pg_relation_size(c.oid)::text AS heap,
           pg_indexes_size(c.oid)::text AS idx,
           coalesce(s.n_live_tup, c.reltuples::bigint)::text AS rows,
           coalesce(s.n_dead_tup, 0)::text AS dead
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_all_tables s ON s.relid = c.oid
    WHERE c.relkind IN ('r', 'm')
    ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 15`;
  console.log("\nLargest tables:");
  console.log(`  ${"table".padEnd(40)} ${"total".padStart(10)} ${"heap".padStart(10)} ${"indexes".padStart(10)} ${"live rows".padStart(11)} ${"dead".padStart(9)}`);
  for (const t of tables) {
    console.log(`  ${t.name.padEnd(40)} ${mb(t.total).padStart(10)} ${mb(t.heap).padStart(10)} ${mb(t.idx).padStart(10)} ${t.rows.padStart(11)} ${t.dead.padStart(9)}`);
  }

  const indexes = await sql<{ name: string; size: string }[]>`
    SELECT schemaname || '.' || indexrelname AS name, pg_relation_size(indexrelid)::text AS size
    FROM pg_stat_user_indexes ORDER BY pg_relation_size(indexrelid) DESC LIMIT 10`;
  console.log("\nLargest indexes:");
  for (const i of indexes) console.log(`  ${i.name.padEnd(56)} ${mb(i.size).padStart(10)}`);

  const span = await sql<{ t: string; n: string; first: string | null; last: string | null }[]>`
    SELECT 'factor_scores' AS t, count(DISTINCT computed_date)::text AS n, min(computed_date)::text AS first, max(computed_date)::text AS last FROM factor_scores
    UNION ALL
    SELECT 'prices', count(DISTINCT date)::text, min(date)::text, max(date)::text FROM prices`;
  console.log("\nHistory span:");
  for (const s of span) console.log(`  ${s.t.padEnd(14)} ${s.n} distinct dates, ${s.first} → ${s.last}`);
  return Number(db.size);
}

// ── Reader-facing data that must survive the prune ──────────────────────────
// Mirrors what the site reads: latest computed_date's score rows (screener/rankings), each
// ticker's latest score rows (detail page), and each ticker's latest close (screener/TTM).
async function readerFingerprint() {
  const [r] = await sql<{ latest: string | null; latest_rows: string; per_ticker: string; per_ticker_hash: string; close_hash: string }[]>`
    WITH latest AS (SELECT max(computed_date) AS d FROM factor_scores),
         tl AS (SELECT DISTINCT ON (ticker, factor) ticker, factor, computed_date, score, completeness, sub_scores::text AS ss
                FROM factor_scores ORDER BY ticker, factor, computed_date DESC),
         pl AS (SELECT DISTINCT ON (ticker) ticker, date, close FROM prices ORDER BY ticker, date DESC)
    SELECT (SELECT d::text FROM latest) AS latest,
           (SELECT count(*) FROM factor_scores WHERE computed_date = (SELECT d FROM latest))::text AS latest_rows,
           (SELECT count(*) FROM tl)::text AS per_ticker,
           (SELECT md5(string_agg(concat_ws('|', ticker, factor, computed_date, score, completeness, ss), ',' ORDER BY ticker, factor)) FROM tl) AS per_ticker_hash,
           (SELECT md5(string_agg(concat_ws('|', ticker, date, close), ',' ORDER BY ticker)) FROM pl) AS close_hash`;
  return r;
}

// ── Backup ──────────────────────────────────────────────────────────────────
type TableManifest = { file: string; columns: readonly string[]; rows: number; sumCol: string; sum: number; nonNull: number; minDate: string | null; maxDate: string | null };

type Stats = { rows: string; sum: string | null; nonnull: string; mind: string | null; maxd: string | null; writes: string };
// `writes` = cumulative insert/update/delete counters, which change on any committed write.
const tableStats = async (t: (typeof TABLES)[number]) =>
  (await sql.unsafe<Stats[]>(
    `SELECT count(*)::text AS rows, sum(${t.sumCol})::text AS sum, count(${t.sumCol})::text AS nonnull,
            min(${t.dateCol})::text AS mind, max(${t.dateCol})::text AS maxd,
            (SELECT concat_ws('/', n_tup_ins, n_tup_upd, n_tup_del) FROM pg_stat_user_tables WHERE relname = '${t.name}') AS writes
     FROM ${t.name}`))[0];
// A float sum() can differ in its last digits between identical runs (parallel aggregation order),
// so it's compared with a relative tolerance; everything else must match exactly.
const sumClose = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-9);
const sameStats = (a: Stats, b: Stats) =>
  a.rows === b.rows && a.nonnull === b.nonnull && a.mind === b.mind && a.maxd === b.maxd &&
  a.writes === b.writes && sumClose(Number(a.sum ?? 0), Number(b.sum ?? 0));

async function backup(dir: string) {
  mkdirSync(dir, { recursive: true });
  const manifest: Record<string, TableManifest> = {};
  for (const t of TABLES) {
    const s = await tableStats(t);
    const file = `${t.name}.csv.gz`;
    // COPY runs on its own short-lived connection so the shared client never has to issue a
    // query after a COPY stream on the same session.
    const copyConn = postgres(process.env.DATABASE_URL!.trim(), { max: 1, connect_timeout: 15, onnotice: () => {} });
    try {
      const stream = await copyConn.unsafe(`COPY ${t.name} (${t.cols.join(", ")}) TO STDOUT (FORMAT csv)`).readable();
      await pipeline(stream, createGzip(), createWriteStream(join(dir, file)));
    } finally {
      await copyConn.end();
    }
    // Stats identical before and after the copy ⇒ nothing wrote to the table mid-copy, so the
    // file and the reference stats describe the same data.
    const s2 = await tableStats(t);
    if (!sameStats(s, s2)) fail(`${t.name} changed during backup — is compute-scores running?`);
    manifest[t.name] = { file, columns: t.cols, rows: Number(s.rows), sumCol: t.sumCol, sum: Number(s.sum ?? 0), nonNull: Number(s.nonnull), minDate: s.mind, maxDate: s.maxd };
    console.log(`  ${t.name}: ${s.rows} rows → ${file}`);
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ createdAt: new Date().toISOString(), tables: manifest }, null, 2));
  return manifest;
}

// Re-read each gzip and recompute row count / checksum column / date range from the file itself.
async function verifyBackup(dir: string, manifest: Record<string, TableManifest>) {
  for (const t of TABLES) {
    const m = manifest[t.name];
    const sumIdx = t.cols.indexOf(t.sumCol as never), dateIdx = t.cols.indexOf(t.dateCol as never);
    let rows = 0, sum = 0, nonNull = 0, minDate: string | null = null, maxDate: string | null = null;
    const rl = createInterface({ input: createReadStream(join(dir, m.file)).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      rows++;
      // checksum + date columns precede any quoted (jsonb/text-with-comma) field in both layouts
      const fields = line.split(",", Math.max(sumIdx, dateIdx) + 1);
      const v = fields[sumIdx];
      if (v !== "") { sum += Number(v); nonNull++; }
      const d = fields[dateIdx];
      if (minDate == null || d < minDate) minDate = d;
      if (maxDate == null || d > maxDate) maxDate = d;
    }
    const sumOk = Math.abs(sum - m.sum) <= Math.max(1e-6, Math.abs(m.sum) * 1e-9);
    const ok = rows === m.rows && nonNull === m.nonNull && sumOk && minDate === m.minDate && maxDate === m.maxDate;
    console.log(`  ${t.name}: file rows=${rows} db rows=${m.rows} | ${t.sumCol} sum file=${sum.toFixed(4)} db=${m.sum.toFixed(4)} | dates ${minDate}→${maxDate} ${ok ? "OK" : "MISMATCH"}`);
    if (!ok) fail(`backup verification failed for ${t.name}`);
  }
}

// ── VACUUM FULL over a verified single session ──────────────────────────────
async function vacuumFull(url: URL) {
  // Supabase transaction pooler (6543) can hop backends between statements; the session pooler
  // (same host, 5432) or a direct connection pins one backend, which VACUUM + SET needs.
  const sessUrl = new URL(url.toString());
  if (sessUrl.port === "6543") sessUrl.port = "5432";
  const s = postgres(sessUrl.toString(), { max: 1, connect_timeout: 15, onnotice: () => {} });
  try {
    const [a] = await s`SELECT pg_backend_pid() AS pid`;
    await s.unsafe(`SET lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
    await s.unsafe(`SET statement_timeout = '${VACUUM_STATEMENT_TIMEOUT}'`);
    const [b] = await s`SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS lt`;
    if (a.pid !== b.pid || b.lt === "0") fail("could not pin a single session with lock_timeout set — not running VACUUM FULL");
    console.log(`  session pinned (port ${sessUrl.port}), lock_timeout=${b.lt}, statement_timeout=${VACUUM_STATEMENT_TIMEOUT}`);
    for (const t of TABLES) {
      const t0 = Date.now();
      await s.unsafe(`VACUUM (FULL, ANALYZE) ${t.name}`);
      console.log(`  VACUUM FULL ${t.name}: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  } finally {
    await s.end();
  }
}

async function main() {
  const url = await identity();
  await report("Before");

  const cutoff = retentionCutoff(TODAY);
  const prunable = await countPrunable(sql, cutoff);
  const sizes = await sql<{ name: string; total: string; rows: string }[]>`
    SELECT relname AS name, pg_total_relation_size(oid)::text AS total,
           (SELECT count(*) FROM factor_scores)::text AS rows FROM pg_class WHERE relname = 'factor_scores'
    UNION ALL
    SELECT relname, pg_total_relation_size(oid)::text, (SELECT count(*) FROM prices)::text FROM pg_class WHERE relname = 'prices'`;
  let vacuumNeed = 0;
  console.log(`\nRetention ${RETENTION_DAYS} days (keep dates ≥ ${cutoff}; each ticker's newest row always kept):`);
  for (const s of sizes) {
    const del = s.name === "factor_scores" ? prunable.factorScores : prunable.prices;
    const keepFrac = Number(s.rows) ? (Number(s.rows) - del) / Number(s.rows) : 0;
    const need = Number(s.total) * keepFrac;
    vacuumNeed += need;
    console.log(`  ${s.name.padEnd(14)} delete ${del} of ${s.rows} rows (${(100 * (1 - keepFrac)).toFixed(1)}%); ~${mb(Number(s.total) - need)} reclaimable; VACUUM FULL scratch ≈ ${mb(need)}`);
  }
  console.log(`  VACUUM FULL needs ≈ ${mb(vacuumNeed * 1.25)} free disk (incl. 25% margin).`);
  const before = await readerFingerprint();
  console.log(`  reader fingerprint: latest=${before.latest} (${before.latest_rows} rows), ${before.per_ticker} ticker×factor latest rows`);

  if (!APPLY) {
    console.log("\nDry run — nothing changed.");
    return;
  }

  // GitHub starts the "21:30 UTC" cron hours late (observed 03:27–05:28 UTC), so a clock window
  // alone can't rule out overlap. Safe = today's run has already written today's scores (so the
  // next run can't start before 21:30 UTC) AND it's before 21:00 UTC.
  const hour = new Date().getUTCHours() + new Date().getUTCMinutes() / 60;
  if (before.latest !== TODAY) fail(`today's compute-scores run hasn't finished yet (latest scores ${before.latest}, today ${TODAY}) — wait for it`);
  if (hour >= 21) fail("too close to the next compute-scores run (after 21:00 UTC) — run tomorrow after it finishes");
  if (!BACKUP_DIR) fail("--apply requires --backup-dir=<dir>");

  const dir = resolve(BACKUP_DIR, `prolepsy-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  console.log(`\nBackup → ${dir}`);
  const manifest = await backup(dir);
  console.log("Verifying backup...");
  await verifyBackup(dir, manifest);
  if (BACKUP_ONLY) {
    console.log("\n--backup-only: backup written and verified; nothing deleted.");
    return;
  }

  // Free disk isn't visible over SQL, so bound the transient WAL a bulk DELETE generates: pause
  // while pg_wal > WAL_PAUSE_MB until checkpoints recycle it; abort if it won't drain.
  const WAL_PAUSE_MB = 400, WAL_MAX_WAIT_MS = 10 * 60_000;
  const walMb = async () => {
    try { return Number((await sql<{ mb: string }[]>`SELECT (sum(size) / 1048576)::text AS mb FROM pg_ls_waldir()`)[0].mb); }
    catch { return null; } // not permitted → no throttle info
  };
  let walPeak = (await walMb()) ?? 0;
  const throttle = async () => {
    let mbNow = await walMb();
    if (mbNow == null) return;
    walPeak = Math.max(walPeak, mbNow);
    const t0 = Date.now();
    while (mbNow != null && mbNow > WAL_PAUSE_MB) {
      if (Date.now() - t0 > WAL_MAX_WAIT_MS) fail(`pg_wal stuck at ${mbNow.toFixed(0)} MB > ${WAL_PAUSE_MB} MB — stopped mid-prune (safe: completed dates are committed; backup at ${dir})`);
      console.log(`  pg_wal ${mbNow.toFixed(0)} MB > ${WAL_PAUSE_MB} MB — pausing 30s for checkpoint`);
      await new Promise((r) => setTimeout(r, 30_000));
      mbNow = await walMb();
    }
  };

  console.log(`\nDeleting (lock_timeout 5s per statement; WAL throttle at ${WAL_PAUSE_MB} MB)...`);
  await pruneHistory(sql, TODAY, { lockTimeoutMs: LOCK_TIMEOUT_MS, beforeEachDate: throttle, log: (m) => console.log(`  ${m}`) });
  console.log(`  pg_wal peak observed: ${walPeak.toFixed(0)} MB`);

  const after = await readerFingerprint();
  if (after.latest !== before.latest || after.latest_rows !== before.latest_rows ||
      after.per_ticker !== before.per_ticker || after.per_ticker_hash !== before.per_ticker_hash ||
      after.close_hash !== before.close_hash) {
    fail(`reader-facing data changed by prune — restore from ${dir}`);
  }
  console.log("  reader fingerprint unchanged ✓");

  if (VACUUM_FULL) {
    console.log("\nVACUUM FULL...");
    await vacuumFull(url);
  }

  await report("After");
}

main()
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1; })
  .finally(() => sql.end());
