import { test } from "node:test";
import assert from "node:assert/strict";
import type { CompanyFacts } from "@/lib/ingestion/edgar-client";
import { masterIndexDates, parseMasterIndex, quartersBetween } from "@/lib/ingestion/edgar-index";
import {
  DryRunStore,
  formatReport,
  reportHasErrors,
  runIncrementalRefresh,
  type EdgarSource,
  type RefreshOptions,
  type RefreshStore,
  type TickerImporter,
} from "@/lib/ingestion/incremental-refresh";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type Row = { cik: string; form: string; filed: string; accession: string };

/** A master.idx body in EDGAR's real layout (header, dashes, pipe-delimited rows). */
function masterIdx(rows: Row[]): string {
  return [
    "Description:           Daily Index of EDGAR Dissemination Feed",
    "",
    "CIK|Company Name|Form Type|Date Filed|File Name",
    "--------------------------------------------------------------------------------",
    "1000275|ROYAL BANK OF CANADA|424B2|20261125|edgar/data/1000275/0000950103-26-018142.txt", // not a periodic report
    ...rows.map((r) => `${r.cik}|CO ${r.cik}|${r.form}|${r.filed.replaceAll("-", "")}|edgar/data/${r.cik}/${r.accession}.txt`),
  ].join("\n");
}

/** Company Facts whose only contents are facts from the given accessions. */
function factsWith(cik: string, accessions: string[]): CompanyFacts {
  return {
    cik: Number(cik),
    entityName: `CO ${cik}`,
    facts: {
      "us-gaap": {
        Revenues: {
          label: "Revenues",
          units: {
            USD: accessions.map((accn, i) => ({
              start: "2026-07-01", end: "2026-09-30", val: 100 + i, accn, fy: 2026, fp: "Q3", form: "10-Q", filed: "2026-11-01",
            })),
          },
        },
      },
    },
  };
}

class FakeEdgar implements EdgarSource {
  indexes = new Map<string, Row[]>();           // index date → filings disseminated that day
  facts = new Map<string, string[]>();          // cik → accessions currently in Company Facts
  factsFail = new Set<string>();                // ciks whose Company Facts fetch throws
  indexFail = new Set<string>();                // index dates whose fetch throws
  published = (today: string) => [...this.indexes.keys()].filter((d) => d <= today);
  today = "2099-01-01";
  scanned: string[] = [];
  async listIndexDates(year: number, quarter: number) {
    return this.published(this.today).filter((d) => Number(d.slice(0, 4)) === year && Math.ceil(Number(d.slice(5, 7)) / 3) === quarter);
  }
  async fetchIndex(date: string) {
    if (this.indexFail.has(date)) throw new Error(`EDGAR HTTP 503 for master.${date}`);
    this.scanned.push(date);
    const rows = this.indexes.get(date);
    return rows ? masterIdx(rows) : null;
  }
  async fetchCompanyFacts(cik: string) {
    if (this.factsFail.has(cik)) throw new Error("EDGAR HTTP 503");
    const a = this.facts.get(cik);
    return a ? factsWith(cik, a) : null;
  }
}

class FakeImporter implements TickerImporter {
  calls: string[] = [];
  failing = new Set<string>();
  async importTicker(ticker: string) {
    this.calls.push(ticker);
    if (this.failing.has(ticker)) throw new Error("db-error: connection reset");
    return "ok" as const;
  }
}

const universe = new Map([
  ["320193", ["AAPL"]],
  ["789019", ["MSFT"]],
  ["1652044", ["GOOG", "GOOGL"]], // two share classes, one CIK
]);

function harness() {
  const edgar = new FakeEdgar();
  const importer = new FakeImporter();
  const store: RefreshStore = DryRunStore.empty(); // in-memory store
  const run = (today: string, extra: Partial<RefreshOptions> = {}) => {
    edgar.today = today;
    edgar.scanned = [];
    importer.calls = [];
    return runIncrementalRefresh({ store, edgar, importer }, {
      today, universe, bootstrapSince: async () => "2026-11-01", ...extra,
    });
  };
  return { edgar, importer, store, run };
}

const acc = (n: number) => `0000000000-26-${String(n).padStart(6, "0")}`;

// ---------------------------------------------------------------------------
// Index parsing
// ---------------------------------------------------------------------------

test("master index parsing keeps periodic reports, strips CIK zeros, dedupes co-registrant rows", () => {
  const text = masterIdx([
    { cik: "0000320193", form: "10-Q", filed: "2026-11-02", accession: acc(1) },
    { cik: "320193", form: "10-Q", filed: "2026-11-02", accession: acc(1) },     // duplicate listing
    { cik: "789019", form: "8-K", filed: "2026-11-02", accession: acc(2) },      // not a periodic report
    { cik: "789019", form: "10-K/A", filed: "2026-11-02", accession: acc(3) },
  ]);
  assert.deepEqual(parseMasterIndex(text), [
    { accession: acc(1), cik: "320193", form: "10-Q", filedDate: "2026-11-02" },
    { accession: acc(3), cik: "789019", form: "10-K/A", filedDate: "2026-11-02" },
  ]);
  assert.deepEqual(masterIndexDates(["company.20261127.idx", "master.20261127.idx", "master.20261125.idx", "sitemap.20261127.xml"]),
    ["2026-11-25", "2026-11-27"]);
  assert.deepEqual(quartersBetween("2026-12-20", "2027-01-05"), [{ year: 2026, quarter: 4 }, { year: 2027, quarter: 1 }]);
});

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

test("a skipped week is caught up: every index since the cursor is scanned, holidays don't block", async () => {
  const { edgar, importer, store, run } = harness();
  edgar.indexes.set("2026-11-10", [{ cik: "320193", form: "10-K", filed: "2026-11-10", accession: acc(1) }]);
  edgar.indexes.set("2026-11-13", []);
  edgar.facts.set("320193", [acc(1)]);
  const r1 = await run("2026-11-14");
  assert.equal(await store.getCursor(), "2026-11-13");
  assert.deepEqual(r1.imported.map((f) => f.accession), [acc(1)]);

  // No run on 2026-11-21. Two weeks of indexes (Thanksgiving 11-26 has none) arrive before the next run.
  for (const d of ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27"]) edgar.indexes.set(d, []);
  edgar.indexes.set("2026-11-17", [{ cik: "789019", form: "10-Q", filed: "2026-11-17", accession: acc(2) }]);
  edgar.indexes.set("2026-11-24", [{ cik: "1652044", form: "10-Q", filed: "2026-11-24", accession: acc(3) }]);
  edgar.facts.set("789019", [acc(2)]);
  edgar.facts.set("1652044", [acc(3)]);
  const r2 = await run("2026-11-28");
  assert.deepEqual(edgar.scanned, ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27"]);
  assert.equal(await store.getCursor(), "2026-11-27");
  assert.deepEqual(r2.imported.map((f) => f.accession), [acc(2), acc(3)]);
  assert.deepEqual(importer.calls, ["MSFT", "GOOG", "GOOGL"]); // AAPL not re-imported; both GOOG classes refreshed
  assert.equal(reportHasErrors(r2), false);
});

test("an amendment to an already-imported quarter re-imports the company", async () => {
  const { edgar, importer, store, run } = harness();
  edgar.indexes.set("2026-11-03", [{ cik: "320193", form: "10-Q", filed: "2026-11-03", accession: acc(1) }]);
  edgar.facts.set("320193", [acc(1)]);
  await run("2026-11-07");
  assert.deepEqual(importer.calls, ["AAPL"]);

  edgar.indexes.set("2026-11-12", [{ cik: "320193", form: "10-Q/A", filed: "2026-11-12", accession: acc(9) }]);
  edgar.facts.set("320193", [acc(1), acc(9)]); // restated values now in Company Facts, filed later
  const r = await run("2026-11-14");
  assert.deepEqual(r.imported.map((f) => [f.form, f.accession]), [["10-Q/A", acc(9)]]);
  assert.deepEqual(importer.calls, ["AAPL"]);
  const statuses = await store.listByStatus(["imported"]);
  assert.deepEqual(statuses.map((f) => f.accession).sort(), [acc(1), acc(9)]);
});

test("a filing missing from Company Facts stays pending, imports once it appears, expires if it never does", async () => {
  const { edgar, importer, store, run } = harness();
  edgar.indexes.set("2026-11-10", [
    { cik: "320193", form: "10-K", filed: "2026-11-10", accession: acc(1) },
    { cik: "789019", form: "10-K/A", filed: "2026-11-10", accession: acc(2) }, // e.g. a Part III-only amendment
  ]);
  edgar.facts.set("320193", []);     // filed, but Company Facts hasn't caught up
  edgar.facts.set("789019", []);
  const r1 = await run("2026-11-14");
  assert.deepEqual(r1.waiting.map((f) => [f.accession, f.ageDays]), [[acc(1), 4], [acc(2), 4]]);
  assert.deepEqual(importer.calls, []);                       // nothing to import yet
  assert.equal(reportHasErrors(r1), false);                   // waiting is normal, not a failure

  edgar.facts.set("320193", [acc(1)]);                        // Company Facts catches up for AAPL only
  const r2 = await run("2026-11-21");
  assert.deepEqual(r2.imported.map((f) => f.accession), [acc(1)]);
  assert.deepEqual(r2.waiting.map((f) => f.accession), [acc(2)]);
  assert.deepEqual(importer.calls, ["AAPL"]);

  const r3 = await run("2026-12-12");                         // 32 days later, still absent
  assert.deepEqual(r3.expired.map((f) => f.accession), [acc(2)]);
  assert.match(r3.expired[0].reason, /not in Company Facts after 30 days/);
  assert.deepEqual(await store.listByStatus(["pending"]), []);
});

test("a partial failure is retried next run: failed company stays pending, the rest are not redone", async () => {
  const { edgar, importer, store, run } = harness();
  edgar.indexes.set("2026-11-10", [
    { cik: "320193", form: "10-Q", filed: "2026-11-10", accession: acc(1) },
    { cik: "789019", form: "10-Q", filed: "2026-11-10", accession: acc(2) },
    { cik: "1652044", form: "10-Q", filed: "2026-11-10", accession: acc(3) },
  ]);
  for (const [cik, a] of [["320193", acc(1)], ["789019", acc(2)], ["1652044", acc(3)]]) edgar.facts.set(cik, [a]);
  importer.failing.add("MSFT");        // DB write error
  edgar.factsFail.add("1652044");      // SEC 503 after retries

  const r1 = await run("2026-11-14");
  assert.deepEqual(r1.imported.map((f) => f.accession), [acc(1)]);
  assert.deepEqual(r1.retrying.map((f) => [f.accession, f.attempts]), [[acc(2), 1], [acc(3), 1]]);
  assert.match(r1.retrying[0].error, /MSFT: db-error/);
  assert.match(r1.retrying[1].error, /Company Facts fetch failed/);
  assert.equal(await store.getCursor(), "2026-11-10"); // the scan itself completed
  assert.equal(reportHasErrors(r1), true);   // CI run shows red

  importer.failing.clear();
  edgar.factsFail.clear();
  const r2 = await run("2026-11-21");
  assert.deepEqual(r2.imported.map((f) => f.accession), [acc(2), acc(3)]);
  assert.deepEqual(importer.calls, ["MSFT", "GOOG", "GOOGL"]); // AAPL not redone
  assert.equal(reportHasErrors(r2), false);
});

test("repeated failures give up after maxAttempts, stay visible, and --retry-failed requeues them", async () => {
  const { edgar, importer, store, run } = harness();
  edgar.indexes.set("2026-11-10", [{ cik: "789019", form: "10-Q", filed: "2026-11-10", accession: acc(2) }]);
  edgar.facts.set("789019", [acc(2)]);
  importer.failing.add("MSFT");
  await run("2026-11-14", { maxAttempts: 2 });
  const r2 = await run("2026-11-15", { maxAttempts: 2 });
  assert.deepEqual(r2.failed.map((f) => [f.accession, f.attempts]), [[acc(2), 2]]);
  const r3 = await run("2026-11-16", { maxAttempts: 2 });
  assert.deepEqual(importer.calls, []);                                  // no longer retried automatically
  assert.deepEqual(r3.stillFailed.map((f) => f.accession), [acc(2)]);    // but still reported
  assert.ok(formatReport(r3).some((l) => l.startsWith("Failed earlier (rerun with --retry-failed): 1")));

  importer.failing.clear();
  const r4 = await run("2026-11-17", { maxAttempts: 2, retryFailed: true });
  assert.equal(r4.requeued, 1);
  assert.deepEqual(r4.imported.map((f) => f.accession), [acc(2)]);
  assert.deepEqual(await store.listByStatus(["failed"]), []);
});

test("an interrupted scan keeps the cursor at the last complete date and resumes there", async () => {
  const { edgar, store, run } = harness();
  for (const d of ["2026-11-10", "2026-11-11", "2026-11-12"]) edgar.indexes.set(d, []);
  edgar.indexes.set("2026-11-11", [{ cik: "320193", form: "10-Q", filed: "2026-11-11", accession: acc(1) }]);
  edgar.indexFail.add("2026-11-12");
  const r1 = await run("2026-11-14");
  assert.equal(await store.getCursor(), "2026-11-11");
  assert.match(r1.scan.error ?? "", /503/);
  assert.equal(reportHasErrors(r1), true);
  assert.equal(r1.waiting.length, 1); // filings already recorded are still processed this run

  edgar.indexFail.clear();
  await run("2026-11-14");
  assert.deepEqual(edgar.scanned, ["2026-11-12"]);
  assert.equal(await store.getCursor(), "2026-11-12");
});

test("dry run walks the same path but leaves the underlying store untouched", async () => {
  const { edgar, store, run } = harness();
  edgar.indexes.set("2026-11-10", [{ cik: "320193", form: "10-Q", filed: "2026-11-10", accession: acc(1) }]);
  edgar.facts.set("320193", []);
  await run("2026-11-14");                         // real run: one pending filing, cursor 11-10
  edgar.indexes.set("2026-11-17", [{ cik: "789019", form: "10-Q", filed: "2026-11-17", accession: acc(2) }]);
  edgar.facts.set("320193", [acc(1)]);
  edgar.facts.set("789019", [acc(2)]);

  const before = JSON.stringify([await store.getCursor(), await store.listByStatus(["pending", "imported", "failed", "expired"])]);
  const importer = new FakeImporter();
  edgar.today = "2026-11-21";
  const dry = await runIncrementalRefresh(
    { store: await DryRunStore.wrap(store), edgar, importer },
    { today: "2026-11-21", universe, bootstrapSince: async () => "2026-11-09" },
  );
  assert.deepEqual(dry.imported.map((f) => f.accession), [acc(1), acc(2)]); // what a real run would do
  assert.equal(dry.scan.to, "2026-11-17");
  const after = JSON.stringify([await store.getCursor(), await store.listByStatus(["pending", "imported", "failed", "expired"])]);
  assert.equal(after, before);
});

test("an original 10-Q lagging Company Facts by months is tracked from a --since rescan until it lands", async () => {
  const { edgar, importer, run } = harness();
  // Like XOM: 10-Q filed 2026-08-03, still absent from Company Facts in late November.
  edgar.indexes.set("2026-08-03", [{ cik: "320193", form: "10-Q", filed: "2026-08-03", accession: acc(7) }]);
  edgar.indexes.set("2026-11-27", []);
  edgar.facts.set("320193", []);
  const r1 = await run("2026-11-29", { since: "2026-07-01" });
  assert.equal(r1.scan.datesScanned, 2);
  assert.deepEqual(r1.waiting.map((f) => [f.accession, f.ageDays]), [[acc(7), 118]]); // not expired at 30 days
  assert.deepEqual(r1.expired, []);

  edgar.facts.set("320193", [acc(7)]); // SEC catches up weeks later
  const r2 = await run("2026-12-19");
  assert.deepEqual(r2.imported.map((f) => f.accession), [acc(7)]);
  assert.deepEqual(importer.calls, ["AAPL"]);
});

test("an original filing that never reaches Company Facts expires after 180 days", async () => {
  const { edgar, store, run } = harness();
  edgar.indexes.set("2026-08-03", [{ cik: "789019", form: "10-Q", filed: "2026-08-03", accession: acc(8) }]);
  edgar.facts.set("789019", []);
  await run("2026-08-08", { since: "2026-08-01" });
  assert.equal((await run("2027-01-30")).expired.length, 0);   // day 180: still pending
  const r = await run("2027-01-31");                           // day 181
  assert.deepEqual(r.expired.map((f) => f.accession), [acc(8)]);
  assert.match(r.expired[0].reason, /after 180 days/);
  assert.deepEqual(await store.listByStatus(["pending"]), []);
});
