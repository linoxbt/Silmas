import { newId } from "@silmas/core";
import { createDb, type Db } from "./client";
import { orgs, projects } from "./schema";

/** Creates an isolated org and project for a test. */
export async function seedProject(db: Db, slug = "acme-payments") {
  const orgId = newId("org");
  await db.insert(orgs).values({ id: orgId, name: `Test ${orgId}` });
  const [project] = await db
    .insert(projects)
    .values({ id: newId("prj"), orgId, slug, repo: "acme/golden-api" })
    .returning();
  return { orgId, project: project! };
}

export const testDb = () => createDb();
