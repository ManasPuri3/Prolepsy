// Postgres-backed RefreshStore (tables: fundamentals_refresh_state, fundamentals_filings —
// see schema.ts / migrations/0003). Takes the postgres.js client as a parameter so tests can
// point it at a disposable database.

import type { Sql } from "postgres";
import type { IndexFiling } from "./edgar-index";
import type { FilingStatus, RefreshStore, StoredFiling } from "./incremental-refresh";

export class PgRefreshStore implements RefreshStore {
  constructor(private readonly sql: Sql) {}

  async getCursor(): Promise<string | null> {
    const r = await this.sql`SELECT last_scanned_index_date::text AS d FROM fundamentals_refresh_state WHERE id = 1`;
    return (r[0]?.d as string | undefined) ?? null;
  }

  async commitScannedDate(date: string, filings: IndexFiling[]): Promise<number> {
    return this.sql.begin(async (tx) => {
      let added = 0;
      if (filings.length > 0) {
        const rows = filings.map((f) => ({ accession: f.accession, cik: f.cik, form: f.form, filed_date: f.filedDate }));
        const res = await tx`
          INSERT INTO fundamentals_filings ${tx(rows, "accession", "cik", "form", "filed_date")}
          ON CONFLICT (accession, cik) DO NOTHING
          RETURNING accession`;
        added = res.length;
      }
      await tx`
        INSERT INTO fundamentals_refresh_state (id, last_scanned_index_date, updated_at)
        VALUES (1, ${date}, now())
        ON CONFLICT (id) DO UPDATE SET last_scanned_index_date = EXCLUDED.last_scanned_index_date, updated_at = now()`;
      return added;
    }) as Promise<number>;
  }

  async listByStatus(statuses: FilingStatus[]): Promise<StoredFiling[]> {
    const rows = await this.sql`
      SELECT accession, cik, form, filed_date::text AS filed_date, status, attempts, last_error
      FROM fundamentals_filings WHERE status IN ${this.sql(statuses)}
      ORDER BY filed_date, cik, accession`;
    return rows.map((r) => ({
      accession: r.accession, cik: r.cik, form: r.form, filedDate: r.filed_date,
      status: r.status as FilingStatus, attempts: Number(r.attempts), lastError: r.last_error ?? null,
    }));
  }

  async resolve(cik: string, accessions: string[], status: "imported" | "expired", note: string | null): Promise<void> {
    if (accessions.length === 0) return;
    await this.sql`
      UPDATE fundamentals_filings SET status = ${status}, last_error = ${note}, updated_at = now()
      WHERE cik = ${cik} AND accession IN ${this.sql(accessions)}`;
  }

  async recordError(cik: string, accessions: string[], error: string, maxAttempts: number): Promise<void> {
    if (accessions.length === 0) return;
    await this.sql`
      UPDATE fundamentals_filings
      SET attempts = attempts + 1, last_error = ${error}, updated_at = now(),
          status = CASE WHEN attempts + 1 >= ${maxAttempts} THEN 'failed' ELSE 'pending' END
      WHERE cik = ${cik} AND accession IN ${this.sql(accessions)}`;
  }

  async requeueFailed(): Promise<number> {
    const r = await this.sql`
      UPDATE fundamentals_filings SET status = 'pending', attempts = 0, updated_at = now()
      WHERE status = 'failed' RETURNING accession`;
    return r.length;
  }
}
