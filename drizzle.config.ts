import { config } from "dotenv";
import type { Config } from "drizzle-kit";

// drizzle-kit CLI does not auto-load .env.local (only .env).
// Explicitly load it here so DATABASE_URL is available during generate and migrate.
config({ path: ".env.local" });

export default {
  schema: "./src/lib/db/schema.ts",
  out: "./migrations",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!.trim(),
  },
} satisfies Config;
