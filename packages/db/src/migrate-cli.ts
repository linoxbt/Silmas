import { closeDb, createDb } from "./client";
import { runMigrations } from "./migrate";

const db = createDb();
await runMigrations(db);
await closeDb(db);
console.log("migrations applied");
