// Surfaces data completeness directly (PRODUCT.md: "credible by transparency").
// Never silently hides thin coverage.
export default function Completeness({
  score,
  completeness,
}: {
  score: number | null;
  completeness: number;
}) {
  if (score === null) {
    return (
      <span className="rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-ink-muted">
        Not scored
      </span>
    );
  }

  const pct = Math.round(completeness * 100);
  const limited = completeness < 0.5;

  if (limited) {
    return (
      <span
        className="tnum inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
        style={{
          color: "var(--warn-deep)",
          background: "color-mix(in oklch, var(--warn) 16%, white)",
        }}
        title="Fewer than half of this factor's metrics are available. Treat the score as low-confidence."
      >
        <span aria-hidden>⚠</span>
        Limited data · {pct}%
      </span>
    );
  }

  return (
    <span
      className="tnum rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-ink-muted"
      title="Share of this factor's metrics that were available."
    >
      {pct}% data
    </span>
  );
}
