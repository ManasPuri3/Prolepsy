import { readFileSync } from "fs";

// ---------------------------------------------------------------------------
// iShares ETF holdings CSV parser
//
// iShares ETF exports include a metadata preamble before the column header row.
// The parser skips rows until it finds "Ticker" and "Name", then treats that
// row as the header. The "Sector" column is extracted when present and mapped
// to a canonical GICS sector name + numeric code.
//
// iShares Sector → GICS mapping: all names match except "Communication"
// which iShares uses for the GICS "Communication Services" sector.
// ---------------------------------------------------------------------------

export type HoldingRecord = {
  ticker: string;
  name: string;
  gicsSector: string | null;
  gicsSectorCode: number | null;
};

// iShares uses "Communication"; GICS standard is "Communication Services".
const ISHARES_SECTOR_MAP: Record<string, string> = {
  Communication: "Communication Services",
};

export const GICS_SECTOR_CODES: Record<string, number> = {
  Energy:                    10,
  Materials:                 15,
  Industrials:               20,
  "Consumer Discretionary":  25,
  "Consumer Staples":        30,
  "Health Care":             35,
  Financials:                40,
  "Information Technology":  45,
  "Communication Services":  50,
  Utilities:                 55,
  "Real Estate":             60,
};

function normalizeSector(raw: string): string {
  const trimmed = raw.trim();
  return ISHARES_SECTOR_MAP[trimmed] ?? trimmed;
}

export function parseISharesHoldings(csvPath: string): HoldingRecord[] {
  const raw = readFileSync(csvPath, "utf-8");
  const lines = raw.split(/\r?\n/);

  // Find the header row — the first row that has both "Ticker" and "Name".
  let headerIdx = -1;
  let tickerCol = -1;
  let nameCol = -1;
  let sectorCol = -1;
  let assetClassCol = -1;

  for (let i = 0; i < lines.length; i++) {
    const cols = splitCsvRow(lines[i]);
    const lower = cols.map((c) => c.toLowerCase().trim());
    if (lower.includes("ticker") && lower.includes("name")) {
      headerIdx = i;
      tickerCol = lower.indexOf("ticker");
      nameCol = lower.indexOf("name");
      sectorCol = lower.indexOf("sector");
      assetClassCol = lower.indexOf("asset class");
      break;
    }
  }

  if (headerIdx === -1) {
    throw new Error(`No header row found in ${csvPath}`);
  }

  const results: HoldingRecord[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const cols = splitCsvRow(lines[i]);
    if (cols.length < Math.max(tickerCol, nameCol) + 1) continue;

    // Skip non-equity rows (cash, derivatives, other funds, footer disclaimer text)
    if (assetClassCol >= 0) {
      const assetClass = (cols[assetClassCol] ?? "").trim();
      if (assetClass && assetClass.toLowerCase() !== "equity") continue;
    }

    const ticker = cols[tickerCol].trim().replace(/^"/, "").replace(/"$/, "");
    const name   = cols[nameCol].trim().replace(/^"/, "").replace(/"$/, "");

    // Skip empty rows and obvious non-ticker entries
    if (!ticker || ticker === "-" || ticker.length > 10) continue;

    let gicsSector: string | null = null;
    let gicsSectorCode: number | null = null;

    if (sectorCol >= 0 && cols[sectorCol]) {
      const raw = cols[sectorCol].trim().replace(/^"/, "").replace(/"$/, "");
      if (raw && raw !== "-") {
        gicsSector = normalizeSector(raw);
        gicsSectorCode = GICS_SECTOR_CODES[gicsSector] ?? null;
      }
    }

    results.push({ ticker, name, gicsSector, gicsSectorCode });
  }

  return results;
}

// Minimal CSV row splitter that handles quoted fields with commas.
function splitCsvRow(line: string): string[] {
  const cols: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      cols.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

// ---------------------------------------------------------------------------
// Chunk helper — used by scripts to batch API calls
// ---------------------------------------------------------------------------

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}
