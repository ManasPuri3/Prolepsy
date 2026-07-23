import postgres from "postgres";
import fs from "node:fs";
function loadEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return out;
}
async function main() {
  const env = loadEnv("C:/Users/seaha/Desktop/Prolepsy/.env.local");
  const sql = postgres(env.DATABASE_URL_POOLER, { ssl: "require" });

  // CDE specifically
  const [cde] = await sql`
    SELECT s.ticker, s.shares_outstanding, s.size_bucket, p.close,
           (s.shares_outstanding * p.close) as market_cap
    FROM securities s
    LEFT JOIN LATERAL (SELECT close FROM prices WHERE ticker=s.ticker ORDER BY date DESC LIMIT 1) p ON true
    WHERE s.ticker='CDE'
  `;
  console.log("CDE after fix:", {
    shares: Number(cde.shares_outstanding).toLocaleString(),
    price: cde.close,
    market_cap: "$" + (Number(cde.market_cap) / 1e9).toFixed(2) + "B",
    bucket: cde.size_bucket,
  });

  // Diff against backup
  const rows = await sql`
    SELECT b.ticker, b.name, b.shares_outstanding::numeric as before, s.shares_outstanding::numeric as after,
           b.size_bucket as bucket_before, s.size_bucket as bucket_after
    FROM securities_backup_20260715_cover b
    JOIN securities s ON s.ticker = b.ticker
    WHERE b.shares_outstanding IS DISTINCT FROM s.shares_outstanding
  `;
  console.log(`\nTotal tickers with shares_outstanding change from cover-page fix: ${rows.length}`);

  const priceRows = await sql`SELECT DISTINCT ON (ticker) ticker, close FROM prices ORDER BY ticker, date DESC`;
  const priceMap = new Map(priceRows.map((r: any) => [r.ticker, r.close]));

  const enriched = rows.map((r: any) => {
    const before = r.before != null ? Number(r.before) : null;
    const after = r.after != null ? Number(r.after) : null;
    const ratio = before && after ? Math.max(after / before, before / after) : null;
    const price = priceMap.get(r.ticker) as number | undefined;
    const mcBefore = before != null && price != null ? before * price : null;
    const mcAfter = after != null && price != null ? after * price : null;
    return { ticker: r.ticker, name: r.name, before, after, ratio, mcBefore, mcAfter, bucket_before: r.bucket_before, bucket_after: r.bucket_after };
  });
  enriched.sort((a: any, b: any) => (b.ratio ?? 0) - (a.ratio ?? 0));

  console.log("\nTop 25 by ratio:");
  console.table(enriched.slice(0, 25).map((r: any) => ({
    ticker: r.ticker,
    name: r.name?.slice(0, 30),
    before: r.before?.toLocaleString(),
    after: r.after?.toLocaleString(),
    ratio: r.ratio?.toFixed(3) + "x",
    bucket: r.bucket_before !== r.bucket_after ? `${r.bucket_before}->${r.bucket_after}` : r.bucket_after,
  })));

  const bucketChanges = enriched.filter((r: any) => r.bucket_before !== r.bucket_after);
  console.log(`\nSize bucket changes from this fix: ${bucketChanges.length}`);
  console.table(bucketChanges.map((r: any) => ({ ticker: r.ticker, name: r.name, transition: `${r.bucket_before} -> ${r.bucket_after}` })));

  await sql.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
