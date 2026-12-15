import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Db = PostgresJsDatabase<typeof schema> & { $client: postgres.Sql };

/** DATABASE_URL, or NETLIFY_DB_URL when the app runs on Netlify Database. */
export function createDb(url = process.env.DATABASE_URL ?? process.env.NETLIFY_DB_URL): Db {
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = postgres(url, { max: Number(process.env.SILMAS_DB_POOL ?? 10), onnotice: () => {} });
  return drizzle(client, { schema }) as Db;
}

export async function closeDb(db: Db) {
  await db.$client.end({ timeout: 5 });
}
