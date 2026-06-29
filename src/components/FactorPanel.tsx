"use client";

import { useState } from "react";
import type { FactorScore } from "@/lib/types";
import { FACTOR_META, scoreBand } from "@/lib/factors";
import Completeness from "./Completeness";

function MiniBar({
  percentile,
  color,
}: {
  percentile: number;
  color: string;
}) {
  return (
    <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-surface-3">
      {/* peer-average reference at the midpoint */}
      <span
        aria-hidden
        className="absolute top-0 h-full w-px bg-line-strong"
        style={{ left: "50%" }}
      />
      <span
        className="absolute left-0 top-0 h-full rounded-full"
        style={{ width: `${percentile}%`, background: color }}
      />
    </div>
  );
}

export default function FactorPanel({
  factor,
  defaultOpen = false,
}: {
  factor: FactorScore;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const meta = FACTOR_META[factor.factor];
  const band = scoreBand(factor.score);
  const isNA = factor.score === null;
  const panelId = `factor-${factor.factor}`;

  return (
    <div className="border-b border-line last:border-b-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={panelId}
        className="group flex w-full items-center gap-4 px-1 py-4 text-left transition-colors hover:bg-surface-2/60"
      >
        {/* Factor identity */}
        <span
          aria-hidden
          className="mt-0.5 size-2.5 shrink-0 rounded-full"
          style={{ background: meta.colorVar }}
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="font-semibold text-ink-strong">{meta.label}</span>
            <Completeness score={factor.score} completeness={factor.completeness} />
          </span>
          <span className="mt-0.5 block text-[13px] text-ink-muted">
            {band.label}
            {!isNA && (
              <span className="text-ink-muted">
                {" · "}vs. {factor.peerN} peers
              </span>
            )}
          </span>
        </span>

        {/* Score + chevron */}
        <span className="flex items-center gap-3">
          {isNA ? (
            <span className="text-lg font-semibold text-ink-muted">—</span>
          ) : (
            <span className="text-right">
              <span
                className="tnum text-2xl font-bold leading-none text-ink-strong"
                data-numeric
              >
                {Math.round(factor.score!)}
              </span>
              <span className="text-[11px] text-ink-muted"> /100</span>
            </span>
          )}
          <svg
            aria-hidden
            viewBox="0 0 16 16"
            className="size-4 text-ink-muted transition-transform duration-200 group-hover:text-ink-soft"
            style={{ transform: open ? "rotate(180deg)" : "none" }}
          >
            <path
              d="M4 6l4 4 4-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </button>

      {/* Header score bar (skipped for N/A) */}
      {!isNA && (
        <div className="-mt-1 mb-3 px-1">
          <div className="relative h-2 w-full overflow-hidden rounded-full bg-surface-3">
            <span
              aria-hidden
              className="absolute top-0 h-full w-px bg-line-strong"
              style={{ left: "50%" }}
            />
            <span
              className="absolute left-0 top-0 h-full rounded-full"
              style={{
                width: `${factor.score}%`,
                background: meta.colorVar,
                transformOrigin: "left",
                animation: "bar-grow var(--dur-slow) var(--ease-out) both",
              }}
            />
          </div>
        </div>
      )}

      {/* Expandable detail */}
      <div
        id={panelId}
        className="grid transition-[grid-template-rows] duration-200 ease-out"
        style={{ gridTemplateRows: open ? "1fr" : "0fr" }}
      >
        <div className="overflow-hidden">
          <div className="px-1 pb-5">
            <p className="max-w-prose text-[14px] leading-relaxed text-ink-soft">
              {factor.narrative}
            </p>

            <table className="mt-4 w-full border-collapse text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-ink-muted">
                  <th className="pb-2 pr-4 font-medium">Metric</th>
                  <th className="pb-2 pr-4 text-right font-medium">Value</th>
                  <th className="pb-2 pr-4 text-right font-medium">Peer median</th>
                  <th className="w-[34%] pb-2 pl-4 font-medium">Percentile</th>
                </tr>
              </thead>
              <tbody>
                {factor.subScores.map((s) => (
                  <tr
                    key={s.metricKey}
                    className="border-t border-line align-middle"
                  >
                    <td className="py-2.5 pr-4 text-ink">{s.label}</td>
                    <td className="tnum py-2.5 pr-4 text-right text-ink-strong" data-numeric>
                      {s.rawDisplay ?? <span className="text-ink-muted">—</span>}
                    </td>
                    <td className="tnum py-2.5 pr-4 text-right text-ink-muted" data-numeric>
                      {s.peerMedianDisplay ?? "—"}
                    </td>
                    <td className="py-2.5 pl-4">
                      {s.available && s.percentile !== null ? (
                        <div className="flex items-center gap-2">
                          <MiniBar percentile={s.percentile} color={meta.colorVar} />
                          <span
                            className="tnum w-7 shrink-0 text-right text-[12px] text-ink-soft"
                            data-numeric
                          >
                            {Math.round(s.percentile)}
                          </span>
                        </div>
                      ) : (
                        <span className="text-[12px] text-ink-muted">No data</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
