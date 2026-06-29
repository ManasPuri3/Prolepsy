import { notFound } from "next/navigation";
import type { Metadata } from "next";
import TopBar from "@/components/TopBar";
import EquityHeader from "@/components/EquityHeader";
import PriceChart from "@/components/PriceChart";
import FactorRadar from "@/components/FactorRadar";
import FactorPanel from "@/components/FactorPanel";
import { getEquityDetail } from "@/lib/equity-data";
import { FACTOR_ORDER } from "@/lib/factors";
import { formatDate } from "@/lib/format";

export const dynamic = "force-dynamic"; // always fetch fresh data; no static pre-render

export async function generateMetadata({
  params,
}: {
  params: Promise<{ ticker: string }>;
}): Promise<Metadata> {
  const { ticker } = await params;
  const equity = await getEquityDetail(ticker);
  if (!equity) return { title: "Not found — Prolepsy" };
  return {
    title: `${equity.ticker} ${equity.name} — Prolepsy`,
    description: `Peer-relative factor profile for ${equity.name} (${equity.ticker}) within ${equity.peerGroup.label}.`,
  };
}

export default async function EquityPage({
  params,
}: {
  params: Promise<{ ticker: string }>;
}) {
  const { ticker } = await params;
  const equity = await getEquityDetail(ticker);
  if (!equity) notFound();

  return (
    <div className="min-h-full bg-surface">
      <TopBar />
      <EquityHeader equity={equity} />

      <main className="mx-auto max-w-6xl px-6 py-8">
        {/* Price history — larger, centered, range-toggleable */}
        <div className="mb-6">
          <PriceChart ticker={equity.ticker} />
        </div>

        {/* Peer-group disclosure — what every score is measured against */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[10px] border border-line bg-surface-2 px-4 py-3 text-[13px]">
          <svg viewBox="0 0 16 16" className="size-4 text-ink-muted" aria-hidden>
            <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
            <path d="M8 7.2v3.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            <circle cx="8" cy="5" r="0.9" fill="currentColor" />
          </svg>
          <span className="text-ink-soft">
            Scored against{" "}
            <span className="font-semibold text-ink">
              {equity.peerGroup.memberCount} {equity.peerGroup.label}
            </span>{" "}
            companies.
          </span>
          <span className="text-ink-muted">
            Percentile ranks within this peer group — not return forecasts.
          </span>
          <span className="ml-auto tnum text-ink-muted" data-numeric>
            Updated {formatDate(equity.lastUpdated)}
          </span>
        </div>

        <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,400px)_1fr] lg:gap-8">
          {/* Radar panel — the centerpiece */}
          <section className="rounded-[16px] border border-line bg-surface p-6">
            <h2 className="text-[13px] font-semibold uppercase tracking-wide text-ink-muted">
              Factor profile
            </h2>
            <div className="mt-2 flex justify-center">
              <FactorRadar factors={equity.factors} size={380} />
            </div>
            <p className="mt-2 text-center text-[12px] leading-relaxed text-ink-muted">
              Each axis is a peer percentile (0–100). The center number is the
              average of scored factors.
            </p>
          </section>

          {/* Factor breakdown — expandable */}
          <section className="rounded-[16px] border border-line bg-surface px-5 py-5 sm:px-6">
            <div className="mb-1 flex items-baseline justify-between">
              <h2 className="text-[13px] font-semibold uppercase tracking-wide text-ink-muted">
                Factor breakdown
              </h2>
              <span className="text-[12px] text-ink-muted">
                Open a factor for the metrics behind it
              </span>
            </div>
            <div>
              {FACTOR_ORDER.map((key, i) => (
                <FactorPanel
                  key={key}
                  factor={equity.factors[key]}
                  defaultOpen={i === 0}
                />
              ))}
            </div>
          </section>
        </div>

        <p className="mx-auto mt-8 max-w-3xl text-center text-[12px] leading-relaxed text-ink-muted">
          Prolepsy compares companies to their sector peers across public
          fundamentals. Scores are descriptive percentile rankings within a
          peer group, not predictions of future returns. Sector-specific metrics
          apply where standard ones don&rsquo;t fit — for example, banks are
          evaluated on return-on-equity and capital, not industrial leverage.
        </p>
      </main>
    </div>
  );
}
