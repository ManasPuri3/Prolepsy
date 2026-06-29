import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, gte } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { prices, securities } from "@/lib/db/schema";
import type { PriceRange } from "@/lib/types";

const VALID_RANGES: PriceRange[] = ["1M", "6M", "1Y", "5Y"];

// Trading-day lookback counts for each range
const RANGE_DAYS: Record<PriceRange, number> = {
  "1M":  21,
  "6M":  126,
  "1Y":  252,
  "5Y":  1260,
};

// GET /api/equities/[ticker]/prices?range=6M
// Returns daily close series for the PriceChart component.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ ticker: string }> },
) {
  const { ticker } = await params;
  const raw = req.nextUrl.searchParams.get("range") ?? "6M";
  const range = (VALID_RANGES.includes(raw as PriceRange) ? raw : "6M") as PriceRange;

  // Verify ticker exists
  const [sec] = await db
    .select({ ticker: securities.ticker })
    .from(securities)
    .where(and(eq(securities.ticker, ticker.toUpperCase()), eq(securities.isActive, true)));

  if (!sec) {
    return NextResponse.json({ error: "Unknown ticker" }, { status: 404 });
  }

  // Map range to approximate calendar-day lookback (add buffer for weekends/holidays)
  const calendarDays = Math.ceil(RANGE_DAYS[range] * 1.45);
  const cutoff = new Date(Date.now() - calendarDays * 86400000).toISOString().slice(0, 10);

  const rows = await db
    .select({ date: prices.date, close: prices.close })
    .from(prices)
    .where(and(
      eq(prices.ticker, ticker.toUpperCase()),
      gte(prices.date, cutoff),
    ))
    .orderBy(desc(prices.date))
    .limit(RANGE_DAYS[range]);

  // Reverse to oldest-first for the chart, map to { time, value }
  const points = rows
    .reverse()
    .filter((r) => r.close != null)
    .map((r) => ({ time: r.date, value: r.close! }));

  return NextResponse.json({ ticker: ticker.toUpperCase(), range, points });
}
