import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, gte } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { prices, securities } from "@/lib/db/schema";
import { getLivePrice } from "@/lib/live-price";
import type { PriceRange, PricePoint } from "@/lib/types";

const VALID_RANGES: PriceRange[] = ["1M", "6M", "1Y", "5Y"];

// Trading-day lookback counts for each range
const RANGE_DAYS: Record<PriceRange, number> = {
  "1M":  21,
  "6M":  126,
  "1Y":  252,
  "5Y":  1260,
};

// ---------------------------------------------------------------------------
// Market-hours helpers (no holiday calendar — MVP)
// ---------------------------------------------------------------------------

/** Returns today's date string in ET, e.g. "2026-06-30". */
function getETDateString(): string {
  // en-CA locale formats as YYYY-MM-DD, which is exactly what the chart expects
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

/**
 * Returns true if US equity markets are currently open.
 * Rule: Mon–Fri, 9:30 AM – 4:00 PM ET. No holiday calendar (MVP).
 */
function isMarketOpen(): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour:    "numeric",
    minute:  "2-digit",
    hour12:  false,
  }).formatToParts(new Date());

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = get("weekday");                                    // "Mon" … "Sun"
  const mins    = (parseInt(get("hour"), 10) % 24) * 60            // % 24 guards midnight edge
                + parseInt(get("minute"), 10);

  // 9:30 AM = 570 min, 4:00 PM = 960 min
  return weekday !== "Sat" && weekday !== "Sun" && mins >= 570 && mins < 960;
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

// GET /api/equities/[ticker]/prices?range=6M
// Returns daily close series for the PriceChart component.
// During market hours, the final point is overwritten (or appended) with the
// Finnhub live price so the chart stays current. Outside market hours, returns
// DB-only data to avoid showing a stale "live" price as if it were real-time.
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

  // Map range to approximate calendar-day lookback (add buffer for weekends/holidays)
  const calendarDays = Math.ceil(RANGE_DAYS[range] * 1.45);
  const cutoff = new Date(Date.now() - calendarDays * 86400000).toISOString().slice(0, 10);

  // Run DB query and (conditionally) Finnhub fetch in parallel.
  // getLivePrice is only called during market hours to avoid serving a stale
  // Finnhub value (which equals the previous close when markets are closed).
  const marketOpen = isMarketOpen();
  const [rows, liveQuote] = await Promise.all([
    db
      .select({ date: prices.date, close: prices.close })
      .from(prices)
      .where(and(
        eq(prices.ticker, tickerUp),
        gte(prices.date, cutoff),
      ))
      .orderBy(desc(prices.date))
      .limit(RANGE_DAYS[range]),
    marketOpen ? getLivePrice(tickerUp) : Promise.resolve(null),
  ]);

  // Reverse to oldest-first for the chart, map to { time, value }
  const points: PricePoint[] = rows
    .reverse()
    .filter((r) => r.close != null)
    .map((r) => ({ time: r.date, value: r.close! }));

  // Merge live price into chart series only during market hours and only
  // when Finnhub returned a valid quote
  if (marketOpen && liveQuote && points.length > 0) {
    const todayET = getETDateString();
    const last    = points[points.length - 1];

    if (last.time === todayET) {
      // Option A — DB already has today's candle; overwrite its close with the
      // live price so the chart endpoint matches the header price exactly
      points[points.length - 1] = { time: todayET, value: liveQuote.price };
    } else if (todayET > last.time) {
      // Option B — DB is stale (no candle yet for today); append a synthetic
      // live point so the chart extends to the current moment
      points.push({ time: todayET, value: liveQuote.price });
    }
    // If todayET < last.time (shouldn't happen), leave series untouched
  }

  return NextResponse.json({ ticker: tickerUp, range, points });
}
