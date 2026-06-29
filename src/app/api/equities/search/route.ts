import { NextRequest, NextResponse } from "next/server";
import { searchEquities } from "@/lib/equity-data";

// GET /api/equities/search?q={query}&limit={n}
// Autocomplete: returns tickers/names matching the query string.
// Empty q returns the first N active tickers alphabetically.
export async function GET(req: NextRequest) {
  const q     = req.nextUrl.searchParams.get("q") ?? "";
  const limit = Math.min(20, parseInt(req.nextUrl.searchParams.get("limit") ?? "10", 10));

  const results = await searchEquities(q, limit);
  return NextResponse.json(results);
}
