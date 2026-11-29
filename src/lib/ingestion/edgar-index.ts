// Pure helpers for EDGAR's daily filing indexes (no network, no DB).
// https://www.sec.gov/Archives/edgar/daily-index/{YYYY}/QTR{n}/master.{YYYYMMDD}.idx

/** Periodic reports that carry the quarterly/annual statements the importer reads. */
export const REFRESH_FORMS = new Set([
  "10-Q", "10-Q/A", "10-K", "10-K/A", "10-QT", "10-QT/A", "10-KT", "10-KT/A",
]);

export type IndexFiling = {
  accession: string;  // 0000320193-26-000123
  cik: string;        // no leading zeros, matches securities.cik after normalizeCik
  form: string;
  filedDate: string;  // YYYY-MM-DD
};

export const normalizeCik = (cik: string): string => cik.replace(/\D/g, "").replace(/^0+(?=\d)/, "");

/** Parse a master.idx file, keeping only REFRESH_FORMS rows. */
export function parseMasterIndex(text: string): IndexFiling[] {
  const out: IndexFiling[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split("|");
    if (parts.length !== 5 || !/^\d+$/.test(parts[0])) continue; // header / separator lines
    const [cik, , form, filed, fileName] = parts;
    if (!REFRESH_FORMS.has(form.trim())) continue;
    const accession = fileName.match(/(\d{10}-\d{2}-\d{6})\.txt$/)?.[1];
    if (!accession || !/^\d{8}$/.test(filed)) continue;
    // Co-registrant filings list one accession under several CIKs — one row per (accession, cik).
    const key = `${accession}|${normalizeCik(cik)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      accession,
      cik: normalizeCik(cik),
      form: form.trim(),
      filedDate: `${filed.slice(0, 4)}-${filed.slice(4, 6)}-${filed.slice(6, 8)}`,
    });
  }
  return out;
}

/** Dates (YYYY-MM-DD) that have a published master index, from a quarter directory listing. */
export function masterIndexDates(fileNames: string[]): string[] {
  const out: string[] = [];
  for (const n of fileNames) {
    const m = n.match(/^master\.(\d{4})(\d{2})(\d{2})\.idx$/);
    if (m) out.push(`${m[1]}-${m[2]}-${m[3]}`);
  }
  return out.sort();
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Calendar quarters touched by [start, end], in order. */
export function quartersBetween(start: string, end: string): { year: number; quarter: number }[] {
  const out: { year: number; quarter: number }[] = [];
  let y = Number(start.slice(0, 4)), q = Math.ceil(Number(start.slice(5, 7)) / 3);
  const ey = Number(end.slice(0, 4)), eq = Math.ceil(Number(end.slice(5, 7)) / 3);
  while (y < ey || (y === ey && q <= eq)) {
    out.push({ year: y, quarter: q });
    if (++q > 4) { q = 1; y++; }
  }
  return out;
}
