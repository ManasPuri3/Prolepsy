import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { securities } from "@/lib/db/schema";
import { getHistoricalPrices } from "@/lib/yahoo-finance";
import type { PriceRange, PricePoint } from "@/lib/types";

const VALID_RANGES: PriceRange[] = ["1M", "6M", "1Y", "5Y"];

// Trading-day lookback counts for each range
const RANGE_DAYS: Record<PriceRange, number> = {
  "1M":  21,
  "6M":  126,
  "1Y":  252,
  "5Y":  1260,
};

// GET /api/equities/[ticker]/prices?range=6M
// Returns daily close series for the PriceChart component, sourced entirely from
// Yahoo Finance (no DB, no live-quote merge — Yahoo's chart data already reflects
// the current session).
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ ticker: string }> },
) {
  const { ticker } = await params;
  const raw = req.nextUrl.searchParams.get("range") ?? "6M";
  const range = (VALID_RANGES.includes(raw as PriceRange) ? raw : "6M") as PriceRange;
  const tickerUp = ticker.toUpperCase();

  // Verify ticker exists
  const [sec] = await db
    .select({ ticker: securities.ticker })
    .from(securities)
    .where(and(eq(securities.ticker, tickerUp), eq(securities.isActive, true)));

  if (!sec) {
    return NextResponse.json({ error: "Unknown ticker" }, { status: 404 });
  }

  const { points: history } = await getHistoricalPrices(tickerUp);

  const points: PricePoint[] = history
    .slice(-RANGE_DAYS[range])
    .map((p) => ({ time: p.date, value: p.close }));

  return NextResponse.json({ ticker: tickerUp, range, points });
}
