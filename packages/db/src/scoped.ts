import { and, eq, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/**
 * Mandatory scoped query layer (spec 8, Neon variant): every tenant-scoped read goes through
 * `scope(orgId).where(table, ...conditions)` so the org filter cannot be forgotten.
 */
export function scope(orgId: string) {
  if (!orgId) throw new Error("org scope requires an org id");
  return {
    orgId,
    where<T extends { orgId: PgColumn }>(table: T, ...conds: (SQL | undefined)[]): SQL {
      return and(eq(table.orgId, orgId), ...conds)!;
    },
  };
}
