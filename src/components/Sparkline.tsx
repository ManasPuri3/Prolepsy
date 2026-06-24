// Compact header price sparkline (Google Finance-style). Intentionally simple:
// a trend line tinted by net change, soft area fill, end dot. No axes, no tooltip.
interface SparklineProps {
  data: number[];
  width?: number;
  height?: number;
}

export default function Sparkline({
  data,
  width = 132,
  height = 40,
}: SparklineProps) {
  if (data.length < 2) return null;

  const up = data[data.length - 1] >= data[0];
  const stroke = up ? "var(--pos-deep)" : "var(--neg-deep)";
  const fill = up ? "var(--pos)" : "var(--neg)";

  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = max - min || 1;
  const padY = 4;
  const innerH = height - padY * 2;

  const pts = data.map((v, i) => {
    const x = (i / (data.length - 1)) * width;
    const y = padY + (1 - (v - min) / span) * innerH;
    return [x, y] as const;
  });

  const line = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
  const area = `${line} L${width},${height} L0,${height} Z`;
  const [endX, endY] = pts[pts.length - 1];
  const gradId = `spark-${up ? "up" : "dn"}`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      aria-label={`Trailing one-year price trend, ${up ? "up" : "down"} over the period.`}
      className="overflow-visible"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={fill} stopOpacity={0.18} />
          <stop offset="100%" stopColor={fill} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradId})`} />
      <path
        d={line}
        fill="none"
        stroke={stroke}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
        strokeDasharray={1}
        style={{ animation: "spark-draw var(--dur-slow) var(--ease-out) both" }}
      />
      <circle cx={endX} cy={endY} r={2.4} fill={stroke} stroke="var(--surface)" strokeWidth={1.5} />
    </svg>
  );
}
