import { test } from "node:test";
import assert from "node:assert/strict";
import { RECENT_QUARTERS_WINDOW, sharesPreservePeriods } from "@/lib/ingestion/shares-window";

/** n consecutive quarter-end dates, oldest first, starting 2019-03-31. */
function quarters(n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const y = 2019 + Math.floor(i / 4);
    out.push(`${y}-${["03-31", "06-30", "09-30", "12-31"][i % 4]}`);
  }
  return out;
}

test("quarters that age out of the 16-quarter window keep their stored shares", () => {
  const periods = quarters(24);
  const keep = sharesPreservePeriods(periods, periods);
  assert.equal(RECENT_QUARTERS_WINDOW, 16);
  assert.deepEqual([...keep].sort(), periods.slice(0, 8)); // the 8 oldest
  for (const p of periods.slice(8)) assert.ok(!keep.has(p), `${p} is inside the window`);
});

test("window is measured on periods that actually have diluted-share facts", () => {
  // Q4s often have no standalone diluted-share fact, so 16 fact periods span more than 4 years
  const periods = quarters(28);
  const facts = periods.filter((_, i) => i % 4 !== 3);
  const keep = sharesPreservePeriods(periods, facts);
  const windowStart = [...facts].sort().reverse()[15];
  for (const p of periods) assert.equal(keep.has(p), p < windowStart, p);
});

test("no diluted-share facts at all → every stored value is kept", () => {
  const periods = quarters(10);
  assert.equal(sharesPreservePeriods(periods, []).size, 10);
});

test("fewer facts than the window → only periods before the oldest fact are kept", () => {
  const periods = quarters(10);
  const keep = sharesPreservePeriods(periods, periods.slice(4));
  assert.deepEqual([...keep].sort(), periods.slice(0, 4));
});
