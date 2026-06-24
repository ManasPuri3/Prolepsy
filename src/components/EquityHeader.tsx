import type { EquityDetail } from "@/lib/types";
import {
  formatMarketCap,
  formatPrice,
  formatPct,
  sizeLabel,
} from "@/lib/format";

export default function EquityHeader({ equity }: { equity: EquityDetail }) {
  const up = equity.priceChangePct >= 0;

  return (
    <header className="border-b border-line">
      <div className="mx-auto flex max-w-6xl flex-col gap-5 px-6 py-7 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-[1.75rem] font-bold leading-none text-ink-strong">
              {equity.name}
            </h1>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-ink-soft">
            <span className="font-semibold text-ink">{equity.ticker}</span>
            <span aria-hidden className="text-line-strong">
              ·
            </span>
            <span>{equity.exchange}</span>
            <span
              className="ml-1 rounded-full border border-line bg-surface-2 px-2.5 py-0.5 text-xs font-medium text-ink-soft"
            >
              {sizeLabel(equity.sizeBucket)} {equity.gicsSector}
            </span>
          </div>
        </div>

        <div className="text-left sm:text-right">
          <div className="flex items-baseline gap-2 sm:justify-end">
            <span className="tnum text-2xl font-bold text-ink-strong" data-numeric>
              {formatPrice(equity.price)}
            </span>
            <span
              className="tnum inline-flex items-center gap-0.5 text-sm font-semibold"
              style={{ color: up ? "var(--pos-deep)" : "var(--neg-deep)" }}
            >
              <span aria-hidden>{up ? "▲" : "▼"}</span>
              {formatPct(Math.abs(equity.priceChangePct), false)}
            </span>
          </div>
          <div className="tnum mt-1 text-xs text-ink-muted" data-numeric>
            {formatMarketCap(equity.marketCap)} market cap
          </div>
        </div>
      </div>
    </header>
  );
}
