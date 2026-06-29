import { NextRequest, NextResponse } from "next/server";
import { getScreener } from "@/lib/equity-data";
import type { FactorKey } from "@/lib/factors/definitions";

// GET /api/screener?sector=&size=&sort=value&page=1&pageSize=20
// Returns paginated list of companies with their latest factor scores.
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const result = await getScreener({
    sector:   sp.get("sector")   ?? undefined,
    size:     sp.get("size")     ?? undefined,
    sort:     (sp.get("sort") as FactorKey | null) ?? undefined,
    page:     parseInt(sp.get("page")     ?? "1",  10),
    pageSize: parseInt(sp.get("pageSize") ?? "20", 10),
  });
  return NextResponse.json(result);
}
