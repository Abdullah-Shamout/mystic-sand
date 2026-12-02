import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema";

// Drizzle DB client (node-postgres driver). Reads DATABASE_URL from the environment.
//
// Build-safe / lazy: importing this module must NOT create the Pool or throw. The production
// build runs with DATABASE_URL unset and never reads the DB (storefront reads are runtime-
// dynamic), so a server component may import this module during the DB-free build. The pool is
// created on the FIRST getDb() call and a clear error is thrown only if DATABASE_URL is missing
// AT CALL TIME.

export type Db = NodePgDatabase<typeof schema>;

let pool: Pool | undefined;
let db: Db | undefined;

/** Parse a non-negative-integer env override (milliseconds / count), falling back on unset / empty /
 * non-numeric / negative values so a typo can never produce a NaN that would break every connection. 0 is
 * a valid value (it DISABLES statement_timeout / lock_timeout in Postgres — how the migrate/seed scripts
 * opt out). Read at pool-creation time (inside getDb), never at module scope. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** The Drizzle client, created on first use. Throws if DATABASE_URL is unset at call time. */
export function getDb(): Db {
  if (!db) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is not set. Copy .env.example to .env (see docker-compose.dev.yml).");
    }
    // Conservative, production-safe timeouts so a stalled DB, an exhausted pool or a contended row can't
    // wedge request handlers indefinitely. All overridable via env (safe defaults); migrate / seed /
    // reset-admin disable the two per-query timeouts (DB_STATEMENT_TIMEOUT_MS / DB_LOCK_TIMEOUT_MS = 0) so
    // a slow migration or bulk seed is never aborted mid-flight.
    pool = new Pool({
      connectionString,
      // Bound the pool for a small (~2 vCPU) box so a burst can't open unbounded server-side connections.
      max: envInt("DB_POOL_MAX", 10),
      // Fail fast if no pooled connection becomes available in this window instead of hanging the handler.
      connectionTimeoutMillis: envInt("DB_CONNECTION_TIMEOUT_MS", 5_000),
      // Return a client to the server after it has sat idle this long (frees server-side resources).
      idleTimeoutMillis: envInt("DB_IDLE_TIMEOUT_MS", 30_000),
      // Abort a single query running longer than this — a runaway/hung query can't wedge a handler.
      // Generous vs real work (storefront reads, admin exports are all sub-second); migrate/seed opt out.
      statement_timeout: envInt("DB_STATEMENT_TIMEOUT_MS", 30_000),
      // Abort a statement waiting longer than this to ACQUIRE a lock (row/table) — a contended row can't
      // block a handler indefinitely. Below statement_timeout, and well above the real settle/login/save
      // lock holds (sub-second; verify runs outside the settle lock).
      lock_timeout: envInt("DB_LOCK_TIMEOUT_MS", 10_000),
    });
    db = drizzle(pool, { schema });
  }
  return db;
}

/** The underlying pg Pool (created if needed). Used by the migrate/seed scripts to end() it. */
export function getPool(): Pool {
  getDb();
  return pool!;
}

export { schema };
