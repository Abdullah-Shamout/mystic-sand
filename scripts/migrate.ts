import "dotenv/config";

import { join } from "node:path";

import { migrate } from "drizzle-orm/node-postgres/migrator";

import { getDb, getPool } from "@/server/db";

// This script shares src/server/db's (lazy) pool. Disable its per-statement and lock timeouts here
// (0 = no limit in Postgres) so a large / slow migration is never aborted mid-flight. Set BEFORE the
// first getDb() below, which is where the pool reads these; an explicit env value still wins (`??=`).
process.env.DB_STATEMENT_TIMEOUT_MS ??= "0";
process.env.DB_LOCK_TIMEOUT_MS ??= "0";

// Applies pending migrations from ./drizzle. Run via `npm run db:migrate`.
// Migrations are generated with `npm run db:generate`; they are never run at request time.

async function main() {
  const migrationsFolder = join(process.cwd(), "drizzle");
  await migrate(getDb(), { migrationsFolder });
  console.log("Migrations applied from", migrationsFolder);
}

main()
  .catch((err) => {
    console.error("Migration failed:", err);
    process.exitCode = 1;
  })
  .finally(() => getPool().end());
