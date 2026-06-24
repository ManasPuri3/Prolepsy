export function formatMarketCap(v: number): string {
  if (v >= 1e12) return `$${(v / 1e12).toFixed(2)}T`;
  if (v >= 1e9) return `$${(v / 1e9).toFixed(v >= 100e9 ? 0 : 1)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(0)}M`;
  return `$${v.toLocaleString()}`;
}

export function formatPrice(v: number): string {
  return `$${v.toFixed(2)}`;
}

export function formatPct(v: number, withSign = true): string {
  const sign = withSign && v > 0 ? "+" : "";
  return `${sign}${v.toFixed(2)}%`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

const SIZE_LABEL: Record<string, string> = {
  large: "Large-cap",
  mid: "Mid-cap",
  small: "Small-cap",
};

export function sizeLabel(bucket: string): string {
  return SIZE_LABEL[bucket] ?? bucket;
}
