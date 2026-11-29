// Weekly incremental fundamentals refresh — orchestration only (no DB or network imports).
//
//   1. Scan: read every EDGAR daily master index published since the stored cursor, keep
//      10-K/10-Q filings (incl. amendments) from companies in the active universe, and persist
//      them as pending. Each index date's filings and the cursor move together in one
//      transaction, so a missed week or a crash mid-scan just resumes from the last date.
//   2. Import: for every pending filing, fetch the company's Company Facts. A filing whose
//      accession already appears there is imported by re-running the existing importer for
//      every ticker on that CIK; one that doesn't appear yet stays pending (Company Facts can
//      lag the filing — by months for some filers) and expires only after `expireAfterDays`
//      (amendments) or `originalExpireAfterDays` (original 10-K/10-Q). Fetch/write errors count an
//      attempt; after `maxAttempts` the filing is marked failed and reported every run.
//
// scripts/refresh-fundamentals.ts wires in the real EDGAR client, Postgres store and importer;
// tests/incremental-refresh.test.ts drives it with in-memory fakes.

import { companyFactsAccessions, type CompanyFacts } from "./edgar-client";
import { addDays, daysBetween, parseMasterIndex, quartersBetween, type IndexFiling } from "./edgar-index";

export type FilingStatus = "pending" | "imported" | "failed" | "expired";
export type StoredFiling = IndexFiling & { status: FilingStatus; attempts: number; lastError: string | null };

export interface RefreshStore {
  getCursor(): Promise<string | null>;
  /** Insert this date's filings (existing (accession, cik) rows untouched) and set the cursor to `date`, atomically. Returns rows added. */
  commitScannedDate(date: string, filings: IndexFiling[]): Promise<number>;
  listByStatus(statuses: FilingStatus[]): Promise<StoredFiling[]>;
  resolve(cik: string, accessions: string[], status: "imported" | "expired", note: string | null): Promise<void>;
  /** attempts += 1 and last_error = error; status becomes 'failed' once attempts reaches maxAttempts. */
  recordError(cik: string, accessions: string[], error: string, maxAttempts: number): Promise<void>;
  /** failed → pending with attempts reset. Returns rows requeued. */
  requeueFailed(): Promise<number>;
}

export interface EdgarSource {
  /** Dates (YYYY-MM-DD) with a published master index in that quarter; null if the quarter has no directory. */
  listIndexDates(year: number, quarter: number): Promise<string[] | null>;
  fetchIndex(date: string): Promise<string | null>;
  /** null = EDGAR has no Company Facts for this CIK. Throws on fetch failure. */
  fetchCompanyFacts(cik: string): Promise<CompanyFacts | null>;
}

export interface TickerImporter {
  /** Write (or, in a dry run, preview) this ticker's rows from `facts`. Throws on failure. */
  importTicker(ticker: string, facts: CompanyFacts): Promise<"ok" | "no-data">;
}

export type RefreshOptions = {
  today: string;                        // UTC date of this run
  universe: Map<string, string[]>;      // normalized CIK → active tickers
  since?: string;                       // rescan from this date (inclusive), ignoring the cursor
  bootstrapSince: () => Promise<string>; // first-ever run: where to start
  retryFailed?: boolean;
  maxAttempts?: number;
  expireAfterDays?: number;          // amendments (/A)
  originalExpireAfterDays?: number;  // original 10-K/10-Q
  log?: (line: string) => void;
};

export const DEFAULT_MAX_ATTEMPTS = 5;      // weekly runs → ~5 weeks of retries
// Amendments often carry no XBRL financials at all (e.g. a Part III-only 10-K/A), so one that
// never shows up in Company Facts is dropped after a month. Original 10-K/10-Q filings always
// carry financials; when they are missing it is Company Facts lagging — observed at 3–4 months
// for some utilities/REITs in 2026 — so they are kept much longer.
export const DEFAULT_EXPIRE_AFTER_DAYS = 30;
export const DEFAULT_ORIGINAL_EXPIRE_AFTER_DAYS = 180;
const isAmendment = (form: string) => form.endsWith("/A");

type Item = IndexFiling & { tickers: string[] };
export type RefreshReport = {
  scan: {
    cursorBefore: string | null; from: string | null; to: string | null;
    datesScanned: number; filingsMatched: number; newFilings: number; error: string | null;
  };
  requeued: number;
  imported: Item[];
  waiting: (Item & { ageDays: number })[];                   // pending: not in Company Facts yet
  retrying: (Item & { error: string; attempts: number })[];   // errored this run, will retry
  failed: (Item & { error: string; attempts: number })[];     // errored this run and gave up
  expired: (Item & { reason: string })[];
  stillFailed: (Item & { error: string | null; attempts: number })[]; // failed in earlier runs
};

const errMsg = (e: unknown) => String((e as Error)?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, "<redacted>").slice(0, 300);

export async function runIncrementalRefresh(
  deps: { store: RefreshStore; edgar: EdgarSource; importer: TickerImporter },
  opts: RefreshOptions,
): Promise<RefreshReport> {
  const { store, edgar, importer } = deps;
  const log = opts.log ?? (() => {});
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const expireAfterDays = opts.expireAfterDays ?? DEFAULT_EXPIRE_AFTER_DAYS;
  const originalExpireAfterDays = opts.originalExpireAfterDays ?? DEFAULT_ORIGINAL_EXPIRE_AFTER_DAYS;
  const limitFor = (f: IndexFiling) => (isAmendment(f.form) ? expireAfterDays : originalExpireAfterDays);
  const tickersOf = (cik: string) => opts.universe.get(cik) ?? [];

  const report: RefreshReport = {
    scan: { cursorBefore: null, from: null, to: null, datesScanned: 0, filingsMatched: 0, newFilings: 0, error: null },
    requeued: 0, imported: [], waiting: [], retrying: [], failed: [], expired: [], stillFailed: [],
  };

  // ---- 1. Scan --------------------------------------------------------------------------
  try {
    const cursor = await store.getCursor();
    report.scan.cursorBefore = cursor;
    const start = opts.since ?? (cursor ? addDays(cursor, 1) : await opts.bootstrapSince());
    report.scan.from = start;
    if (start <= opts.today) {
      const published: string[] = [];
      for (const { year, quarter } of quartersBetween(start, opts.today)) {
        published.push(...((await edgar.listIndexDates(year, quarter)) ?? []));
      }
      const toScan = [...new Set(published)].filter((d) => d >= start && d <= opts.today).sort();
      log(`Scanning ${toScan.length} published daily indexes from ${start}${toScan.length ? ` to ${toScan[toScan.length - 1]}` : ""}`);
      for (const date of toScan) {
        const text = await edgar.fetchIndex(date);
        if (text == null) throw new Error(`master index for ${date} is listed but could not be found`);
        const matched = parseMasterIndex(text).filter((f) => tickersOf(f.cik).length > 0);
        report.scan.newFilings += await store.commitScannedDate(date, matched);
        report.scan.filingsMatched += matched.length;
        report.scan.datesScanned++;
        report.scan.to = date;
      }
    }
  } catch (e) {
    report.scan.error = errMsg(e);
    log(`Scan stopped: ${report.scan.error} (cursor left at the last fully scanned date)`);
  }

  // ---- 2. Import ------------------------------------------------------------------------
  if (opts.retryFailed) report.requeued = await store.requeueFailed();

  const byCik = new Map<string, StoredFiling[]>();
  for (const f of await store.listByStatus(["pending"])) {
    byCik.set(f.cik, [...(byCik.get(f.cik) ?? []), f]);
  }
  log(`Pending filings: ${[...byCik.values()].flat().length} across ${byCik.size} companies`);

  const fail = async (filings: StoredFiling[], tickers: string[], error: string) => {
    await store.recordError(filings[0].cik, filings.map((f) => f.accession), error, maxAttempts);
    for (const f of filings) {
      const attempts = f.attempts + 1;
      (attempts >= maxAttempts ? report.failed : report.retrying).push({ ...strip(f), tickers, error, attempts });
    }
  };

  for (const [cik, filings] of byCik) {
    const tickers = tickersOf(cik);
    if (tickers.length === 0) {
      const reason = "CIK is no longer in the active universe";
      await store.resolve(cik, filings.map((f) => f.accession), "expired", reason);
      report.expired.push(...filings.map((f) => ({ ...strip(f), tickers, reason })));
      continue;
    }

    let facts: CompanyFacts | null;
    try {
      facts = await edgar.fetchCompanyFacts(cik);
    } catch (e) {
      await fail(filings, tickers, `Company Facts fetch failed: ${errMsg(e)}`);
      continue;
    }

    const inFacts = facts ? companyFactsAccessions(facts) : new Set<string>();
    const ready = filings.filter((f) => inFacts.has(f.accession));
    const notYet = filings.filter((f) => !inFacts.has(f.accession));

    if (ready.length > 0 && facts) {
      const errors: string[] = [];
      for (const t of tickers) {
        try { await importer.importTicker(t, facts); } catch (e) { errors.push(`${t}: ${errMsg(e)}`); }
      }
      if (errors.length > 0) {
        await fail(ready, tickers, `import failed — ${errors.join("; ")}`);
      } else {
        await store.resolve(cik, ready.map((f) => f.accession), "imported", null);
        report.imported.push(...ready.map((f) => ({ ...strip(f), tickers })));
      }
    }

    const expire: StoredFiling[] = [];
    for (const f of notYet) {
      const ageDays = daysBetween(f.filedDate, opts.today);
      if (ageDays > limitFor(f)) expire.push(f);
      else report.waiting.push({ ...strip(f), tickers, ageDays });
    }
    for (const [group, reason] of [
      [expire.filter((f) => isAmendment(f.form)),
        `still not in Company Facts after ${expireAfterDays} days (amendment with no XBRL financial data, e.g. Part III only)`],
      [expire.filter((f) => !isAmendment(f.form)),
        `still not in Company Facts after ${originalExpireAfterDays} days`],
    ] as const) {
      if (group.length === 0) continue;
      await store.resolve(cik, group.map((f) => f.accession), "expired", reason);
      report.expired.push(...group.map((f) => ({ ...strip(f), tickers, reason })));
    }
  }

  const key = (f: IndexFiling) => `${f.accession}|${f.cik}`;
  const failedThisRun = new Set(report.failed.map(key));
  report.stillFailed = (await store.listByStatus(["failed"]))
    .filter((f) => !failedThisRun.has(key(f)))
    .map((f) => ({ ...strip(f), tickers: tickersOf(f.cik), error: f.lastError, attempts: f.attempts }));

  return report;
}

const rowKey = (cik: string, accession: string) => `${accession}|${cik}`;
const strip = (f: StoredFiling): IndexFiling => ({ accession: f.accession, cik: f.cik, form: f.form, filedDate: f.filedDate });

/** Exit status for CI: non-zero when the scan stopped early or anything errored this run. */
export const reportHasErrors = (r: RefreshReport) => r.scan.error != null || r.retrying.length > 0 || r.failed.length > 0;

export function formatReport(r: RefreshReport): string[] {
  const label = (f: Item) => `${f.tickers.join("/") || `CIK ${f.cik}`} ${f.form} filed ${f.filedDate} (${f.accession})`;
  const section = <T extends Item>(title: string, items: T[], extra: (f: T) => string = () => "") =>
    [`${title}: ${items.length}`, ...items.map((f) => `  ${label(f)}${extra(f)}`)];
  const s = r.scan;
  return [
    `Scan: cursor ${s.cursorBefore ?? "(none — first run)"} → ${s.to ?? s.cursorBefore ?? "(unchanged)"}` +
      ` | ${s.datesScanned} index dates from ${s.from ?? "-"} | ${s.filingsMatched} matching filings (${s.newFilings} new)` +
      (s.error ? ` | STOPPED: ${s.error}` : ""),
    ...(r.requeued ? [`Requeued ${r.requeued} previously failed filings`] : []),
    ...section("Imported", r.imported),
    ...section("Pending (not in Company Facts yet)", r.waiting, (f) => ` — ${f.ageDays}d old`),
    ...section("Errored this run (will retry)", r.retrying, (f) => ` — attempt ${f.attempts}: ${f.error}`),
    ...section("Failed (gave up this run)", r.failed, (f) => ` — after ${f.attempts} attempts: ${f.error}`),
    ...section("Failed earlier (rerun with --retry-failed)", r.stillFailed, (f) => ` — ${f.error ?? ""}`),
    ...section("Expired", r.expired, (f) => ` — ${f.reason}`),
  ];
}

/**
 * Dry-run wrapper: reads come from the real store, every write lands in memory only, so a
 * dry run walks the exact code path of a real one without touching the database.
 */
export class DryRunStore implements RefreshStore {
  private cursor: string | null;
  private rows: Map<string, StoredFiling>;
  private constructor(cursor: string | null, rows: StoredFiling[]) {
    this.cursor = cursor;
    this.rows = new Map(rows.map((r) => [rowKey(r.cik, r.accession), { ...r }]));
  }
  static async wrap(base: RefreshStore): Promise<DryRunStore> {
    return new DryRunStore(await base.getCursor(), await base.listByStatus(["pending", "imported", "failed", "expired"]));
  }
  /** In-memory store with no prior state (dry run before the state tables exist; tests). */
  static empty(): DryRunStore {
    return new DryRunStore(null, []);
  }
  async getCursor() { return this.cursor; }
  async commitScannedDate(date: string, filings: IndexFiling[]) {
    let added = 0;
    for (const f of filings) {
      const k = rowKey(f.cik, f.accession);
      if (!this.rows.has(k)) { this.rows.set(k, { ...f, status: "pending", attempts: 0, lastError: null }); added++; }
    }
    this.cursor = date;
    return added;
  }
  async listByStatus(statuses: FilingStatus[]) { return [...this.rows.values()].filter((r) => statuses.includes(r.status)).map((r) => ({ ...r })); }
  async resolve(cik: string, accessions: string[], status: "imported" | "expired", note: string | null) {
    for (const a of accessions) { const r = this.rows.get(rowKey(cik, a)); if (r) { r.status = status; r.lastError = note; } }
  }
  async recordError(cik: string, accessions: string[], error: string, maxAttempts: number) {
    for (const a of accessions) {
      const r = this.rows.get(rowKey(cik, a));
      if (r) { r.attempts++; r.lastError = error; if (r.attempts >= maxAttempts) r.status = "failed"; }
    }
  }
  async requeueFailed() {
    let n = 0;
    for (const r of this.rows.values()) if (r.status === "failed") { r.status = "pending"; r.attempts = 0; n++; }
    return n;
  }
}
