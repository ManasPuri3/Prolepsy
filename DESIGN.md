<!-- SEED: re-run /impeccable document once there's code to capture the actual tokens and components. -->
---
name: Prolepsy
description: A calm, credible research instrument for comparing US equities against their peers.
---

# Design System: Prolepsy

## 1. Overview

**Creative North Star: "The Daylight Instrument"**

Prolepsy is a precision instrument read in full daylight. The surface is pure, bright, and quiet —
nothing competes with the data. The credibility comes not from dark "terminal" theatrics but from
clarity: clean white space, exact alignment, and one calm indigo voice that guides the eye without
shouting. Approachable on the surface, rigorous underneath. A user should feel like they are holding
a well-made tool, not navigating a dashboard.

The interface stays near-monochrome so the one place color earns its keep — the five-factor radar and
its score indicators — reads instantly. The indigo anchor (a cobalt/sky hue around OKLCH hue 230)
carries trust and calm without tipping into the navy-and-gold fintech cliché. Color is information
here, never decoration: each factor owns a fixed hue so a returning user learns the chart's language
once and reads it forever.

This system explicitly rejects the generic SaaS look — no Inter-for-everything, no purple→blue
gradients, no identical icon-tile card grids, no eyebrow kickers or 01/02/03 markers scaffolded onto
every section. It equally rejects crypto/neon hype — no dark glows, no neon, no gamified flashing
tickers. Credibility must never curdle into Bloomberg-terminal intimidation, and approachability must
never slide into Robinhood-style gamification.

**Key Characteristics:**
- Pure, bright surface; ink and indigo do the work, not the background.
- One calm accent (indigo, hue ~230); color used as information, not ornament.
- Five fixed factor hues, color-blind-checked, always paired with label + value.
- Tabular numerals and exact alignment everywhere numbers appear.
- Fast, responsive motion — feedback and smooth transitions, never choreography that slows the read.

## 2. Colors

A near-monochrome system: a pure surface, a full ink ramp, one indigo accent, and a small fixed set
of factor hues reserved exclusively for data visualization.

### Primary
- **Indigo Anchor** (OKLCH hue ~230, cobalt/sky; exact L/C `[to be resolved during implementation]`):
  The single brand voice. Used for primary actions, active/selected states, focus rings, links, and
  the brand mark. Kept to a small share of any screen — its restraint is what makes it read as
  considered rather than corporate.

### Neutral
- **Surface** (pure white, target `oklch(1 0 0)`): The default canvas. No hidden warmth, no tint —
  the brightness is the point.
- **Ink ramp** (near-black through mid-gray, chroma ~0; exact steps `[to be resolved]`): Body copy
  sits at the dark end for ≥4.5:1 contrast; secondary labels and captions step lighter but never
  below the AA body bar for their size. Borders and dividers are the lightest steps.

### Factor Hues (data-visualization only — never UI chrome)
Five fixed, well-separated hues, one per factor, so the radar and score bars are legible at a glance.
Final lightness/chroma tuned at implementation and verified against a color-blind simulation; every
use is paired with a text label, the factor name, and the numeric score so meaning never rests on
color alone.
- **Value** — teal/cyan family (hue ~195) `[L/C to be resolved]`
- **Quality** — blue/indigo family (hue ~260, distinct from the brand anchor) `[to be resolved]`
- **Growth** — green family (hue ~150) `[to be resolved]`
- **Momentum** — amber/orange family (hue ~70) `[to be resolved]`
- **Financial Health** — violet/magenta family (hue ~330) `[to be resolved]`

### Named Rules
**The One Voice Rule.** Indigo is the only accent in the UI chrome, and it appears on ≤10% of any
screen. Its rarity is what makes it read as intentional.

**The Color-Is-Information Rule.** Saturated color is reserved for data (the radar, score bars,
factor tags). If a colored element isn't encoding a factor or a state, it's wrong — desaturate it.

**The No-Neon Rule.** No glows, no gradients-as-decoration, no color brighter than the factor palette
demands. Forbidden, not discouraged.

## 3. Typography

**Display Font:** A single characterful technical/geometric sans `[family to be chosen at implementation]`
**Body Font:** Same family, lighter weights `[to be chosen at implementation]`
**Numerals:** Tabular (monospaced-figure) variant of the body font for all financial data.

**Character:** One sans family across the whole product, hierarchy built from weight and size rather
than from mixing typefaces. Clean and fast like Google Finance and Linear, but deliberately not Inter
or a system default — the chosen family should have enough character to avoid the SaaS-template read.

### Hierarchy
- **Display** (heavy weight, `clamp()` max ≤ 6rem, tight line-height): Landing hero and page titles only.
- **Headline** (semibold, ~1.75–2.25rem): Company name on the detail page, section heads.
- **Title** (medium, ~1.125–1.375rem): Card and factor-panel headers.
- **Body** (regular, ~1rem, line-height ~1.5, max 65–75ch): Narrative explanations and prose.
- **Label** (medium, ~0.8125rem): Factor names, metric labels, peer-group disclosure, timestamps.
- **Data** (regular/medium, tabular figures): Every number — scores, ratios, prices, percentiles.

### Named Rules
**The Tabular Numerals Rule.** Every figure in the product uses tabular (fixed-width) numerals so
columns of metrics align and values don't jitter as they update. Non-negotiable for a data tool.

**The Weight-Not-Family Rule.** Build hierarchy by changing weight and size within the one family.
Never pair two similar sans-serifs to fake hierarchy.

## 4. Elevation

Flat by default. Depth comes from tonal layering and hairline borders, not from drop shadows. On a
pure-white surface, panels separate through the lightest ink-ramp borders and subtle background steps,
keeping the daylight, instrument-like calm. Shadows appear only as a response to state — a soft,
diffuse lift on hover for interactive cards, and a slightly stronger shadow for true overlays
(dropdowns, the search panel, modals).

### Named Rules
**The Flat-At-Rest Rule.** Surfaces are flat until the user acts on them. A shadow is feedback, not
decoration — if nothing is hovered, focused, or floating, there is no shadow.

## 5. Components

<!-- No components exist yet. They will be documented on the next scan-mode pass once the UI is built:
buttons, search field + autocomplete, factor radar chart, factor score bar, sub-metric breakdown
table, peer-comparison grid, and data-quality / completeness indicator. -->

## 6. Do's and Don'ts

### Do:
- **Do** keep the surface pure white and let indigo + ink carry the design.
- **Do** reserve saturated color for data — the radar, score bars, and factor tags — and always pair
  a factor's color with its name and value.
- **Do** use tabular numerals for every figure, and align numeric columns exactly.
- **Do** verify the five factor hues against a color-blind simulation, and encode every score with
  label/value/shape so color is never the only signal (WCAG 2.1 AA).
- **Do** keep motion responsive: hover feedback and smooth chart/value transitions, with a
  `prefers-reduced-motion` crossfade-or-instant fallback for every animation.
- **Do** show the work — surface peer-group size, data completeness, and last-updated date next to
  scores, per PRODUCT.md's "credible by transparency" principle.

### Don't:
- **Don't** ship the generic SaaS look: no Inter-for-everything, no purple→blue gradients, no
  identical icon-tile-above-heading card grids, no eyebrow kickers or 01/02/03 numbered section markers.
- **Don't** use crypto/neon hype: no dark-glow gradients, no neon accents, no gamified flashing tickers.
- **Don't** drift into Bloomberg-terminal intimidation (unreadable density) or Robinhood-style
  gamification (confetti, one-number-tells-all framing that trivializes the analysis).
- **Don't** use `background-clip: text` gradient text, or `border-left`/`border-right` > 1px as a
  colored accent stripe. Forbidden.
- **Don't** present ordinal scores with false-precision decimals; show bands and ranges.
- **Don't** let any saturated color into the UI chrome — if it isn't encoding a factor or a state,
  desaturate it.
