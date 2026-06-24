# Product

## Register

product

## Users

Individual investors and equity researchers doing fundamental analysis — from informed retail
through prosumer. Their context: evaluating a stock they're considering, or comparing several
candidates against their sector peers, often with limited time and a need to build conviction
quickly. They want to understand a company's shape (cheap or expensive, high or low quality,
growing or not) without parsing raw 10-Ks or wrestling a Bloomberg terminal.

The job to be done: "Help me understand this company and how it stacks up against its peers, fast,
and show me enough of the underlying data that I can trust the comparison."

## Product Purpose

Prolepsy structures public US-equity financial data into consistent, peer-relative comparisons
across five dimensions — Value, Quality, Growth, Momentum, Financial Health. It is a cross-sectional
comparison engine and research interface, not a predictive model, trading strategy, or backtesting
platform. Scores are percentile rankings within a company's (sector × size) peer group, not
forecasts of returns.

Success looks like: a user searches a ticker, reads the factor radar and a plain-language
explanation in seconds, drills into the sub-metrics behind any score when they want the detail, and
compares two to four peers side by side — leaving with a clearer, well-grounded picture than they
arrived with.

## Brand Personality

Credible, approachable, fast.

- **Credible** — trustworthy enough to inform real money decisions. Trust is earned by showing the
  work: every score traces to its inputs, its peer group, and its data freshness.
- **Approachable** — readable by a non-professional without dumbing down the analysis. No
  intimidation, no jargon walls.
- **Fast** — a company is legible in seconds. The radar chart and narrative carry the first read;
  tables are there when wanted, not in the way.

Voice: plain, precise, quietly confident. Explains rather than asserts. Never hypes.

## Anti-references

- **Generic SaaS template.** No Inter-for-everything, no purple→blue gradients, no identical
  icon-tile-above-heading card grids, no AI-slop scaffolding (eyebrow kickers on every section,
  01/02/03 numbered markers by reflex).
- **Crypto / neon hype dashboards.** No dark-glow gradients, neon accents, gamified flashing
  tickers, or dopamine-loop patterns. This is a research tool, not a casino.
- Adjacent traps to stay clear of: Bloomberg-terminal intimidation (credibility must not mean
  unreadable density) and Robinhood-style gamification (no confetti, no one-number-tells-all framing
  that trivializes the analysis).

## Design Principles

1. **Comparison, not prediction.** The product compares companies to peers; it never forecasts
   returns or implies alpha. Framing, copy, and visuals always read as relative positioning.
2. **Credible by transparency.** Show the work. Every score exposes its sub-metrics, peer median,
   peer group size, and last-updated date. Trust is built by traceability, not by asserting a number.
3. **Fast to first understanding.** Optimize for the seconds-long first read. The radar chart and
   rule-based narrative do the heavy lifting before any dense table appears.
4. **Honest precision.** Scores are ordinal, not exact. Present them as bands and ranges, not
   false-precision decimals. Surface data completeness openly rather than hiding gaps.
5. **Respect the domain and the reader.** Sophisticated underneath, approachable on the surface.
   Sector-aware methodology (Financials and REITs use different metrics) signals real domain
   knowledge without making the user carry that complexity.

## Accessibility & Inclusion

Target WCAG 2.1 AA.

- Body text ≥ 4.5:1 contrast; large text ≥ 3:1; placeholders held to the same body bar.
- Full keyboard navigation across search, detail, and compare flows.
- `prefers-reduced-motion` honored for every animation (crossfade or instant fallback).
- Factor charts and score indicators must not rely on color alone — pair color with label, shape, or
  value so the radar and score bars remain legible for color-blind users.
