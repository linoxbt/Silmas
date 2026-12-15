import { parseArgs } from "node:util";
import { newId } from "@silmas/core";
import { closeDb, createDb, orgs, runMigrations } from "@silmas/db";
import { issueApiToken } from "../src/server/api";

/** First-run setup: apply migrations, create an organization and print its first API token (shown once). */
const { values } = parseArgs({ options: { org: { type: "string", default: "My organization" } } });
const db = createDb();
await runMigrations(db);
const orgId = newId("org");
await db.insert(orgs).values({ id: orgId, name: values.org! });
const token = await issueApiToken(db, orgId, { name: "bootstrap" });
console.log(`org:   ${orgId}\ntoken: ${token}\n\nKeep the token secret: it signs you in to the dashboard and authorizes the API.`);
await closeDb(db);
