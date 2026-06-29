import Link from "next/link";
import TopBar from "@/components/TopBar";
import { searchEquities } from "@/lib/equity-data";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  // Show the first 20 active tickers alphabetically (empty query = alphabetical)
  const equities = await searchEquities("", 20);

  return (
    <div className="min-h-full bg-surface">
      <TopBar />
      <main className="mx-auto max-w-3xl px-6 py-16">
        <h1 className="text-3xl font-bold tracking-tight text-ink-strong">
          Understand a company in seconds.
        </h1>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-ink-soft">
          Prolepsy scores US equities against their sector peers across value,
          quality, growth, momentum, and financial health — so you can see a
          company&rsquo;s shape at a glance, then drill into the numbers behind it.
        </p>

        <h2 className="mt-12 text-[13px] font-semibold uppercase tracking-wide text-ink-muted">
          Companies
        </h2>
        <ul className="mt-3 divide-y divide-line overflow-hidden rounded-[14px] border border-line">
          {equities.map((e) => (
            <li key={e.ticker}>
              <Link
                href={`/equity/${e.ticker}`}
                className="flex items-center justify-between gap-4 bg-surface px-5 py-4 transition-colors hover:bg-surface-2"
              >
                <span>
                  <span className="font-semibold text-ink-strong">{e.ticker}</span>
                  <span className="ml-2 text-ink-soft">{e.name}</span>
                  <span className="mt-0.5 block text-[13px] text-ink-muted">
                    {e.peerLabel}
                  </span>
                </span>
                <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-ink-muted" aria-hidden>
                  <path
                    d="M6 4l4 4-4 4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </Link>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}
