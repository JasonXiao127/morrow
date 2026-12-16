import { defineConfig } from "drizzle-kit";

/**
 * drizzle-kit is configured for inspection only. Migrations are hand-authored
 * under migrations/ because `drizzle-kit generate` cannot rebuild a complete
 * history until the missing meta snapshots exist; keeping every CHECK, partial
 * unique index, and FK explicit and reviewable matters more than generation.
 * The default URL matches the production image contract (/data/morrow.db);
 * override with DATABASE_PATH for local inspection (e.g. ./data/morrow.db).
 */
export default defineConfig({
  schema: "./src/schema.ts",
  out: "./migrations",
  dialect: "sqlite",
  dbCredentials: {
    url: process.env.DATABASE_PATH ?? "/data/morrow.db",
  },
  strict: true,
  verbose: true,
});
