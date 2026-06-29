import { config } from "dotenv";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

// Load .env.local for scripts (tsx) and local Next.js dev.
// In production (Vercel) DATABASE_URL is injected via environment — config() is a no-op.
config({ path: ".env.local" });

const url = process.env.DATABASE_URL?.trim();
if (!url) throw new Error("DATABASE_URL is not set");

// Single connection for scripts (tsx). Next.js API routes use Supabase's
// transaction pooler URL (port 6543) for connection safety in serverless.
export const sql = postgres(url, {
  max: 1,
  idle_timeout: 20,
  connect_timeout: 10,
});

export const db = drizzle(sql, { schema });
