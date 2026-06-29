import { NextRequest, NextResponse } from "next/server";
import { getEquityDetail } from "@/lib/equity-data";

// GET /api/equities/[ticker]
// Returns EquityDetail — company profile, factor scores, sub-score breakdown, narratives.
// Shape matches src/lib/types.ts EquityDetail exactly; no UI changes needed vs mock.
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ ticker: string }> },
) {
  const { ticker } = await params;
  const equity = await getEquityDetail(ticker);
  if (!equity) {
    return NextResponse.json({ error: "Ticker not found" }, { status: 404 });
  }
  return NextResponse.json(equity);
}
