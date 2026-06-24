import { NextRequest, NextResponse } from "next/server";
import { getPriceHistory } from "@/lib/mock-data";
import type { PriceRange } from "@/lib/types";

const VALID_RANGES: PriceRange[] = ["1M", "6M", "1Y", "5Y"];

// GET /api/equities/[ticker]/prices?range=6M
// Returns the daily close series for the requested range. Mock-backed today;
// swaps to FMP daily EOD history later with no change to the client contract.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ ticker: string }> },
) {
  const { ticker } = await params;
  const raw = req.nextUrl.searchParams.get("range") ?? "6M";
  const range = (VALID_RANGES.includes(raw as PriceRange) ? raw : "6M") as PriceRange;

  const points = getPriceHistory(ticker, range);
  if (points.length === 0) {
    return NextResponse.json({ error: "Unknown ticker" }, { status: 404 });
  }

  return NextResponse.json({ ticker: ticker.toUpperCase(), range, points });
}
