// Integration test: the weekly refresh against a real Postgres — migrations, PgRefreshStore,
// and the real importer's upserts. Skipped unless TEST_DATABASE_URL points at a *local*,
// disposable database (it drops and recreates every app table):
//
//   TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55432/postgres npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import type { CompanyFacts } from "@/lib/ingestion/edgar-client";
import type { EdgarSource, TickerImporter } from "@/lib/ingestion/incremental-refresh";

const url = process.env.TEST_DATABASE_URL?.trim();
const isLocal = !!url && /@(127\.0\.0\.1|localhost)(:\d+)?\//.test(url);

test("weekly refresh against Postgres: skipped week, amendment, Company Facts lag, retry, dry run", { skip: !isLocal && "set TEST_DATABASE_URL to a local disposable database" }, async () => {
  process.env.DATABASE_URL = url; // db client reads this at import; must be set first
  const { sql } = await import("@/lib/db/client");
  const { PgRefreshStore } = await import("@/lib/ingestion/refresh-store-pg");
  const { DryRunStore, runIncrementalRefresh, reportHasErrors } = await import("@/lib/ingestion/incremental-refresh");
  const { buildFundamentalRows, writeFundamentalRows } = await import("@/lib/ingestion/fundamentals-import");

  try {
    await sql`SET client_min_messages = warning`; // quiet the DROP IF EXISTS notices
    // ---- fresh schema from the checked-in migrations (proves 0003 applies on top of 0000–0002)
    await sql.unsafe(`DROP TABLE IF EXISTS fundamentals_filings, fundamentals_refresh_state, factor_scores, peer_groups,
      cash_flow_statements, balance_sheets, income_statements, prices, securities CASCADE`);
    const journal = JSON.parse(readFileSync("migrations/meta/_journal.json", "utf8")) as { entries: { tag: string }[] };
    for (const { tag } of journal.entries) {
      for (const stmt of readFileSync(`migrations/${tag}.sql`, "utf8").split("--> statement-breakpoint")) {
        if (stmt.trim()) await sql.unsafe(stmt);
      }
    }
    await sql`INSERT INTO securities (ticker, name, cik, is_active) VALUES ('AAPL', 'Apple', '0000320193', true), ('MSFT', 'Microsoft', '789019', true)`;

    // ---- fake EDGAR: per-date filings, per-CIK Company Facts (revenue for one quarter per accession)
    const indexes = new Map<string, string[]>();     // date → master.idx rows
    const facts = new Map<string, { accn: string; val: number; filed: string }[]>();
    let today = "";
    const idxRow = (cik: string, form: string, filed: string, accn: string) =>
      `${cik}|CO|${form}|${filed.replaceAll("-", "")}|edgar/data/${cik}/${accn}.txt`;
    const companyFacts = (cik: string): CompanyFacts | null => {
      const f = facts.get(cik);
      if (!f) return null;
      return {
        cik: Number(cik), entityName: "CO",
        facts: { "us-gaap": { Revenues: { label: "Revenues", units: { USD: f.map((x) => ({
          start: "2026-07-01", end: "2026-09-30", val: x.val, accn: x.accn, fy: 2026, fp: "Q3",
          form: "10-Q", filed: x.filed,
        })) } } } },
      };
    };
    const edgar: EdgarSource = {
      listIndexDates: async (y, q) => [...indexes.keys()].filter((d) => d <= today && +d.slice(0, 4) === y && Math.ceil(+d.slice(5, 7) / 3) === q),
      fetchIndex: async (d) => ["CIK|Company Name|Form Type|Date Filed|File Name", "-----", ...(indexes.get(d) ?? [])].join("\n"),
      fetchCompanyFacts: async (cik) => companyFacts(cik),
    };
    const failing = new Set<string>();
    const importer: TickerImporter = {
      async importTicker(ticker, f) {
        if (failing.has(ticker)) throw new Error("simulated write failure");
        await writeFundamentalRows(buildFundamentalRows(ticker, f, new Date()));
        return "ok";
      },
    };
    const universe = new Map([["320193", ["AAPL"]], ["789019", ["MSFT"]]]);
    const store = new PgRefreshStore(sql);
    const run = (d: string) => {
      today = d;
      return runIncrementalRefresh({ store, edgar, importer }, { today: d, universe, bootstrapSince: async () => "2026-11-02" });
    };
    const revenue = async (t: string) =>
      (await sql`SELECT revenue::float8 AS r FROM income_statements WHERE ticker = ${t} AND period_end = '2026-09-30'`).map((r) => r.r);
    const filings = async () =>
      (await sql`SELECT accession, status, attempts FROM fundamentals_filings ORDER BY accession`).map((r) => `${r.accession}:${r.status}:${r.attempts}`);

    // Week 1: AAPL 10-Q imported; MSFT 10-Q filed but not yet in Company Facts; first run bootstraps.
    indexes.set("2026-11-03", [idxRow("320193", "10-Q", "2026-11-03", "0000320193-26-000001")]);
    indexes.set("2026-11-05", [idxRow("789019", "10-Q", "2026-11-05", "0000789019-26-000001")]);
    facts.set("320193", [{ accn: "0000320193-26-000001", val: 100, filed: "2026-11-03" }]);
    facts.set("789019", []);
    const w1 = await run("2026-11-07");
    assert.equal(await store.getCursor(), "2026-11-05");
    assert.deepEqual(await revenue("AAPL"), [100]);
    assert.deepEqual(await revenue("MSFT"), []);
    assert.deepEqual(w1.waiting.map((f) => f.accession), ["0000789019-26-000001"]);

    // Week 2 is skipped entirely. By week 3: an AAPL 10-Q/A restates the same quarter (filed 11-12),
    // MSFT's original 10-Q reaches Company Facts, but MSFT's write fails this run.
    indexes.set("2026-11-12", [idxRow("320193", "10-Q/A", "2026-11-12", "0000320193-26-000009")]);
    indexes.set("2026-11-18", []);
    facts.get("320193")!.push({ accn: "0000320193-26-000009", val: 120, filed: "2026-11-12" });
    facts.set("789019", [{ accn: "0000789019-26-000001", val: 50, filed: "2026-11-05" }]);
    failing.add("MSFT");
    const w3 = await run("2026-11-21");
    assert.equal(w3.scan.datesScanned, 2);                       // 11-12 and 11-18, nothing re-read
    assert.equal(await store.getCursor(), "2026-11-18");
    assert.deepEqual(await revenue("AAPL"), [120]);              // amendment overwrote the quarter in place
    assert.equal((await sql`SELECT count(*)::int AS n FROM income_statements WHERE ticker = 'AAPL'`)[0].n, 1);
    assert.deepEqual(await revenue("MSFT"), []);
    assert.equal(reportHasErrors(w3), true);
    assert.deepEqual(await filings(), [
      "0000320193-26-000001:imported:0", "0000320193-26-000009:imported:0", "0000789019-26-000001:pending:1",
    ]);

    // Dry run with a read-only session: reports the retry it would do, writes nothing.
    failing.clear();
    const snapshot = async () => JSON.stringify([await store.getCursor(), await filings(), await revenue("MSFT")]);
    const before = await snapshot();
    await sql`SET default_transaction_read_only = on`;
    today = "2026-11-28";
    const dry = await runIncrementalRefresh(
      { store: await DryRunStore.wrap(store), edgar, importer: { importTicker: async () => "ok" } },
      { today, universe, bootstrapSince: async () => "2026-11-02" },
    );
    await sql`RESET default_transaction_read_only`;
    assert.deepEqual(dry.imported.map((f) => f.accession), ["0000789019-26-000001"]);
    assert.equal(await snapshot(), before);

    // Week 4: the retry succeeds.
    const w4 = await run("2026-11-28");
    assert.deepEqual(w4.imported.map((f) => f.accession), ["0000789019-26-000001"]);
    assert.deepEqual(await revenue("MSFT"), [50]);
    assert.equal(reportHasErrors(w4), false);
    assert.deepEqual(await filings(), [
      "0000320193-26-000001:imported:0", "0000320193-26-000009:imported:0", "0000789019-26-000001:imported:1",
    ]);
  } finally {
    await sql.end();
  }
});
