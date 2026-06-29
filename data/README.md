# Static Universe Data

All three S&P index constituent lists are sourced from iShares ETF holdings pages.
These files are NOT committed to git (they'd go stale and have unclear redistribution
terms). Download fresh copies before running `seed-universe.ts --phase=1`.

## How to download

### sp500.csv — iShares Core S&P 500 ETF (IVV)

1. Go to https://www.ishares.com/us/products/239726/ishares-core-sp-500-etf
2. Click **"Download Holdings"** → select **CSV**
3. Save the file as `data/sp500.csv` in the project root

### sp400.csv — iShares Core S&P Mid-Cap ETF (MDY)

1. Go to https://www.ishares.com/us/products/239763/ishares-core-sp-mid-cap-etf
2. Click **"Download Holdings"** → select **CSV**
3. Save the file as `data/sp400.csv` in the project root

### sp600.csv — iShares Core S&P Small-Cap ETF (IJR)

1. Go to https://www.ishares.com/us/products/239774/ishares-core-sp-small-cap-etf
2. Click **"Download Holdings"** → select **CSV**
3. Save the file as `data/sp600.csv` in the project root

## Expected format

The CSVs contain a metadata preamble (fund name, as-of date, etc.) before the
column headers. The parser in `src/lib/ingestion/universe.ts` automatically
skips metadata rows until it finds the header row containing `Ticker` and `Name`.
Rows with `Asset Class ≠ Equity` are filtered out.

## Gitignore

`data/sp500.csv`, `data/sp400.csv`, and `data/sp600.csv` are listed in `.gitignore`.
Refresh them when you need to reflect current index composition.
