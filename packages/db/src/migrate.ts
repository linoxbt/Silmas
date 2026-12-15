import { migrate } from "drizzle-orm/postgres-js/migrator";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./client";

// a plain path (not new URL(..., import.meta.url)) so bundlers do not treat the folder as an asset
export const migrationsDir = () => process.env.SILMAS_MIGRATIONS_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");

export async function runMigrations(db: Db) {
  await db.$client.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
  await migrate(db, { migrationsFolder: migrationsDir() });
}

