"use client";

import { useState } from "react";
import type { FactorKey, FactorScore } from "@/lib/types";
import { FACTOR_META, FACTOR_ORDER } from "@/lib/factors";

interface FactorRadarProps {
  factors: Record<FactorKey, FactorScore>;
  /** Square px size of the SVG. */
  size?: number;
}

const VIEW = 320;
const CENTER = VIEW / 2;
const R_MAX = 112; // data radius at score 100
const R_LABEL = 148; // axis label ring
const RINGS = [20, 40, 60, 80, 100];

// Extra horizontal/vertical gutters so spelled-out axis labels never clip.
const VB_X = -52;
const VB_Y = -10;
const VB_W = 424;
const VB_H = 350;

// Long labels wrap to two lines on the axis ring.
function labelLines(key: FactorKey, label: string): string[] {
  if (key === "financial_health") return ["Financial", "Health"];
  return [label];
}

function pointAt(angleDeg: number, radius: number) {
  const a = (angleDeg * Math.PI) / 180;
  return { x: CENTER + radius * Math.cos(a), y: CENTER + radius * Math.sin(a) };
}

// Axis angles: start at top (-90°), clockwise, evenly spaced.
const ANGLES = FACTOR_ORDER.map((_, i) => -90 + (360 / FACTOR_ORDER.length) * i);

export default function FactorRadar({ factors, size = 360 }: FactorRadarProps) {
  const [active, setActive] = useState<FactorKey | null>(null);

  const scored = FACTOR_ORDER.map((key) => factors[key].score).filter(
    (s): s is number => s !== null,
  );
  const composite =
    scored.length > 0
      ? Math.round(scored.reduce((a, b) => a + b, 0) / scored.length)
      : null;

  // Data polygon over factors that have a score (skips N/A axes honestly).
  const dataPoints = FACTOR_ORDER.map((key, i) => {
    const score = factors[key].score;
    if (score === null) return null;
    const p = pointAt(ANGLES[i], (score / 100) * R_MAX);
    return { key, ...p, score };
  }).filter((p): p is NonNullable<typeof p> => p !== null);

  const polygon = dataPoints.map((p) => `${p.x},${p.y}`).join(" ");

  const ariaSummary = FACTOR_ORDER.map((key) => {
    const f = factors[key];
    return `${f.label} ${f.score === null ? "not scored" : Math.round(f.score) + " of 100"}`;
  }).join("; ");

  return (
    <figure className="m-0 flex flex-col items-center">
      <svg
        viewBox={`${VB_X} ${VB_Y} ${VB_W} ${VB_H}`}
        width={size}
        height={Math.round((size * VB_H) / VB_W)}
        role="img"
        aria-label={`Factor radar. ${ariaSummary}.`}
        className="max-w-full overflow-visible"
      >
        {/* Grid rings */}
        {RINGS.map((ring) => {
          const pts = ANGLES.map((a) => {
            const p = pointAt(a, (ring / 100) * R_MAX);
            return `${p.x},${p.y}`;
          }).join(" ");
          return (
            <polygon
              key={ring}
              points={pts}
              fill="none"
              stroke="var(--line)"
              strokeWidth={1}
              opacity={ring === 100 ? 0.9 : 0.55}
            />
          );
        })}

        {/* Spokes + axis labels */}
        {FACTOR_ORDER.map((key, i) => {
          const meta = FACTOR_META[key];
          const f = factors[key];
          const isNA = f.score === null;
          const outer = pointAt(ANGLES[i], R_MAX);
          const label = pointAt(ANGLES[i], R_LABEL);
          const cos = Math.cos((ANGLES[i] * Math.PI) / 180);
          const anchor = cos > 0.3 ? "start" : cos < -0.3 ? "end" : "middle";
          const dimmed = active !== null && active !== key;

          return (
            <g key={key} opacity={dimmed ? 0.35 : 1} style={{ transition: "opacity var(--dur) var(--ease-out)" }}>
              <line
                x1={CENTER}
                y1={CENTER}
                x2={outer.x}
                y2={outer.y}
                stroke={isNA ? "var(--line-strong)" : "var(--line)"}
                strokeWidth={1}
                strokeDasharray={isNA ? "3 4" : undefined}
              />
              {/* Axis label: factor name (its hue, wraps if long) + score (ink, tabular).
                  Whole block is vertically centered on the label ring point. */}
              {(() => {
                const lines = labelLines(key, meta.label);
                const lineH = 13.5;
                const rows = lines.length + 1; // names + score row
                const firstY = label.y - ((rows - 1) * lineH) / 2 + 4.5;
                return (
                  <>
                    {lines.map((ln, li) => (
                      <text
                        key={li}
                        x={label.x}
                        y={firstY + li * lineH}
                        textAnchor={anchor}
                        fontSize={12.5}
                        fontWeight={600}
                        fill={meta.deepVar}
                        style={{ letterSpacing: "-0.01em" }}
                      >
                        {ln}
                      </text>
                    ))}
                    <text
                      x={label.x}
                      y={firstY + lines.length * lineH}
                      textAnchor={anchor}
                      fontSize={13}
                      fontWeight={700}
                      fill={isNA ? "var(--ink-muted)" : "var(--ink-strong)"}
                      className="tnum"
                    >
                      {isNA ? "N/A" : Math.round(f.score!)}
                    </text>
                  </>
                );
              })()}
            </g>
          );
        })}

        {/* Data polygon */}
        <g
          style={{
            transformBox: "view-box",
            transformOrigin: "center",
            animation: "radar-pop var(--dur-slow) var(--ease-out) both",
          }}
        >
          {dataPoints.length >= 3 && (
            <polygon
              points={polygon}
              fill="var(--brand)"
              fillOpacity={0.1}
              stroke="var(--brand)"
              strokeOpacity={0.55}
              strokeWidth={2}
              strokeLinejoin="round"
            />
          )}

          {/* Vertices, each in its factor hue */}
          {dataPoints.map((p, idx) => {
            const meta = FACTOR_META[p.key];
            const isActive = active === p.key;
            return (
              <g
                key={p.key}
                style={{
                  transformBox: "view-box",
                  transformOrigin: "center",
                  animation: `vertex-in var(--dur) var(--ease-out) both`,
                  animationDelay: `calc(var(--dur-slow) * 0.55 + ${idx} * 45ms)`,
                }}
                onMouseEnter={() => setActive(p.key)}
                onMouseLeave={() => setActive(null)}
                onFocus={() => setActive(p.key)}
                onBlur={() => setActive(null)}
                tabIndex={0}
                role="button"
                aria-label={`${meta.label}: ${Math.round(p.score)} of 100`}
              >
                {/* Larger transparent hit area for hover/focus */}
                <circle cx={p.x} cy={p.y} r={14} fill="transparent" />
                {isActive && (
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={9}
                    fill={meta.colorVar}
                    opacity={0.18}
                  />
                )}
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={isActive ? 5.5 : 4.5}
                  fill={meta.colorVar}
                  stroke="var(--surface)"
                  strokeWidth={2}
                  style={{ transition: "r var(--dur-fast) var(--ease-out)" }}
                />
              </g>
            );
          })}
        </g>

        {/* Composite score, centered */}
        <text
          x={CENTER}
          y={CENTER - 6}
          textAnchor="middle"
          fontSize={34}
          fontWeight={800}
          fill="var(--ink-strong)"
          className="tnum"
        >
          {composite ?? "—"}
        </text>
        <text
          x={CENTER}
          y={CENTER + 13}
          textAnchor="middle"
          fontSize={10.5}
          fontWeight={600}
          fill="var(--ink-muted)"
          style={{ letterSpacing: "0.04em", textTransform: "uppercase" }}
        >
          Composite
        </text>
      </svg>
    </figure>
  );
}
