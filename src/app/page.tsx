import Link from "next/link";
import TopBar from "@/components/TopBar";
import { getMarketRankings, type RankingEntry } from "@/lib/equity-data";

export const dynamic = "force-dynamic";

function RankingList({ entries, label }: { entries: RankingEntry[]; label: string }) {
  return (
    <div>
      <h3 className="mb-2 text-[13px] font-semibold text-ink-strong">{label}</h3>
      <ul className="divide-y divide-line overflow-hidden rounded-[14px] border border-line">
        {entries.map((entry, i) => (
          <li key={entry.ticker}>
            <Link
              href={`/equity/${entry.ticker}`}
              className="flex items-center gap-3 bg-surface px-4 py-3 transition-colors hover:bg-surface-2"
            >
              <span className="w-4 shrink-0 text-right text-[12px] tabular-nums text-ink-muted">
                {i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="font-semibold text-ink-strong">{entry.ticker}</span>
                <span className="mt-0.5 block truncate text-[12px] text-ink-muted">
                  {entry.name}
                </span>
              </span>
              <span className="shrink-0 text-[13px] font-semibold tabular-nums text-ink-strong">
                {entry.compositeScore.toFixed(1)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default async function HomePage() {
  const { top, bottom, asOf } = await getMarketRankings(10);

  return (
    <div className="min-h-full bg-surface">
      <TopBar />
      <main className="mx-auto max-w-3xl px-6 py-16">
        <h1 className="text-3xl font-bold tracking-tight text-ink-strong">
          Understand a company in seconds.
        </h1>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-ink-soft">
          Prolepsy is a quantitative research platform built for long-term value
          investors conducting fundamental analysis on public equities. It screens
          S&amp;P 1500 stocks across value, quality, growth, momentum, and financial
          health, with each score computed as a percentile rank against sector and
          size-based peer groups. The system transforms SEC EDGAR filings and market
          price data into standardized, comparable signals for consistent equity
          research.
        </p>

        <div className="mt-12 flex items-baseline justify-between">
          <h2 className="text-[13px] font-semibold uppercase tracking-wide text-ink-muted">
            Composite Score Market Rankings
          </h2>
          <span className="text-[12px] text-ink-muted">as of {asOf}</span>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-4">
          <RankingList entries={top} label="Highest Scoring" />
          <RankingList entries={bottom} label="Lowest Scoring" />
        </div>
      </main>
    </div>
  );
}
