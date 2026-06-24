import Link from "next/link";

function Mark() {
  // Small pentagon echoing the factor radar.
  const pts = Array.from({ length: 5 }, (_, i) => {
    const a = (-90 + i * 72) * (Math.PI / 180);
    return `${10 + 8 * Math.cos(a)},${10 + 8 * Math.sin(a)}`;
  }).join(" ");
  return (
    <svg viewBox="0 0 20 20" className="size-5" aria-hidden>
      <polygon points={pts} fill="none" stroke="var(--brand)" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx="10" cy="10" r="2" fill="var(--brand)" />
    </svg>
  );
}

export default function TopBar() {
  return (
    <div className="sticky top-0 z-30 border-b border-line bg-surface/85 backdrop-blur-sm">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-3">
        <Link href="/" className="flex items-center gap-2">
          <Mark />
          <span className="text-[15px] font-bold tracking-tight text-ink-strong">
            Prolepsy
          </span>
        </Link>
        <Link
          href="/"
          className="flex items-center gap-2 rounded-full border border-line bg-surface-2 px-3 py-1.5 text-[13px] text-ink-muted transition-colors hover:border-line-strong hover:text-ink-soft"
        >
          <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden>
            <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10.5 10.5L14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          Search a company
        </Link>
      </div>
    </div>
  );
}
