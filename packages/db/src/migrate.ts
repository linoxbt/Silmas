import { migrate } from "drizzle-orm/postgres-js/migrator";
import { fileURLToPath } from "node:url";
import type { Db } from "./client";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../drizzle", import.meta.url));

export async function runMigrations(db: Db) {
  await db.$client.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}

