"use client";

import { useEffect, useRef, useState } from "react";
import {
  createChart,
  AreaSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
  type Time,
} from "lightweight-charts";
import type { PricePoint, PriceRange } from "@/lib/types";
import { formatPrice } from "@/lib/format";

const RANGES: PriceRange[] = ["1M", "6M", "1Y", "5Y"];
const RANGE_LABEL: Record<PriceRange, string> = {
  "1M": "past month",
  "6M": "past 6 months",
  "1Y": "past year",
  "5Y": "past 5 years",
};

// lightweight-charts renders to canvas and only parses rgb/hex/hsl — it cannot
// read CSS custom properties or oklch/lab(). These are plain-color stand-ins for
// the design tokens used inside the chart (the rest of the UI uses the real vars).
const C = {
  inkMuted: "#6b7280",
  line: "#e7e8ec",
  lineStrong: "#cbd0d8",
  surface: "#ffffff",
  posLine: "#1b8150",
  negLine: "#c13a2b",
  posFill: "27,129,80",
  negFill: "193,58,43",
};

function fmtDate(t: Time): string {
  const iso = typeof t === "string" ? t : "";
  if (!iso) return "";
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

interface Hover {
  date: string;
  value: number;
  x: number;
}

export default function PriceChart({ ticker }: { ticker: string }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Area"> | null>(null);

  const [range, setRange] = useState<PriceRange>("6M");
  const [loading, setLoading] = useState(true);
  const [change, setChange] = useState<{ pct: number; up: boolean } | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);

  // Create the chart once.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;

    const chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: C.inkMuted,
        fontFamily: getComputedStyle(document.body).fontFamily,
        attributionLogo: false,
      },
      grid: {
        horzLines: { color: C.line },
        vertLines: { visible: false },
      },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.1 } },
      timeScale: { borderVisible: false, fixLeftEdge: true, fixRightEdge: true },
      crosshair: {
        mode: CrosshairMode.Magnet,
        vertLine: { color: C.lineStrong, width: 1, style: LineStyle.Solid, labelVisible: false },
        horzLine: { visible: false, labelVisible: false },
      },
      handleScroll: false,
      handleScale: false,
    });

    const series = chart.addSeries(AreaSeries, {
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: true,
      crosshairMarkerRadius: 4,
      crosshairMarkerBorderColor: C.surface,
    });

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.point || param.point.x < 0) {
        setHover(null);
        return;
      }
      const d = param.seriesData.get(series) as { value?: number } | undefined;
      if (d && typeof d.value === "number") {
        // Clamp the tooltip x here (event handler) so render never reads a ref.
        const w = el.clientWidth || 600;
        const x = Math.max(56, Math.min(param.point.x, w - 56));
        setHover({ date: fmtDate(param.time), value: d.value, x });
      }
    });

    chartRef.current = chart;
    seriesRef.current = series;

    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  // Load data when the range changes. State updates happen in the async fetch
  // callback (intended data-loading pattern), so the sync-setState rule is scoped off.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(`/api/equities/${ticker}/prices?range=${range}`)
      .then((r) => r.json())
      .then((data: { points: PricePoint[] }) => {
        if (cancelled || !seriesRef.current || !chartRef.current) return;
        const points = data.points ?? [];
        const first = points[0]?.value;
        const last = points[points.length - 1]?.value;
        const up = last >= first;
        const line = up ? C.posLine : C.negLine;
        const fill = up ? C.posFill : C.negFill;

        seriesRef.current.applyOptions({
          lineColor: line,
          topColor: `rgba(${fill}, 0.22)`,
          bottomColor: `rgba(${fill}, 0.02)`,
          crosshairMarkerBackgroundColor: line,
        });
        seriesRef.current.setData(points as { time: Time; value: number }[]);
        chartRef.current.timeScale().fitContent();

        if (first && last) setChange({ pct: ((last - first) / first) * 100, up });
        setHover(null);
        setLoading(false);
      })
      .catch(() => !cancelled && setLoading(false));

    return () => {
      cancelled = true;
    };
  }, [ticker, range]);
  /* eslint-enable react-hooks/set-state-in-effect */

  return (
    <section className="rounded-[16px] border border-line bg-surface p-5 sm:p-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-h-[1.25rem]">
          {change && (
            <span className="text-[13px] text-ink-soft">
              <span
                className="tnum font-semibold"
                style={{ color: change.up ? "var(--pos-deep)" : "var(--neg-deep)" }}
              >
                {change.up ? "▲" : "▼"} {Math.abs(change.pct).toFixed(2)}%
              </span>{" "}
              <span className="text-ink-muted">{RANGE_LABEL[range]}</span>
            </span>
          )}
        </div>

        <div
          role="group"
          aria-label="Chart range"
          className="flex items-center gap-1 rounded-full border border-line bg-surface-2 p-0.5"
        >
          {RANGES.map((r) => {
            const active = r === range;
            return (
              <button
                key={r}
                type="button"
                onClick={() => setRange(r)}
                aria-pressed={active}
                className={`tnum rounded-full px-3 py-1 text-[13px] font-semibold transition-colors ${
                  active
                    ? "bg-surface text-brand-ink"
                    : "text-ink-muted hover:text-ink-soft"
                }`}
                style={active ? { boxShadow: "0 1px 2px oklch(0 0 0 / 0.08)" } : undefined}
              >
                {r}
              </button>
            );
          })}
        </div>
      </div>

      <div className="relative">
        {hover && (
          <div
            className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-md border border-line bg-surface px-2.5 py-1 text-center shadow-sm"
            style={{ left: hover.x }}
          >
            <div className="tnum text-sm font-bold text-ink-strong">{formatPrice(hover.value)}</div>
            <div className="tnum text-[11px] text-ink-muted">{hover.date}</div>
          </div>
        )}

        <div
          ref={wrapRef}
          className="h-[260px] w-full sm:h-[300px]"
          aria-label={
            change
              ? `${ticker} price chart, ${RANGE_LABEL[range]}, ${
                  change.up ? "up" : "down"
                } ${Math.abs(change.pct).toFixed(1)} percent.`
              : `${ticker} price chart`
          }
        />

        {loading && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="text-[13px] text-ink-muted">Loading…</span>
          </div>
        )}
      </div>
    </section>
  );
}
