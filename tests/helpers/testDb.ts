import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as schema from "@/db/schema";

/**
 * The DDL is a snapshot of the live database, taken with:
 *
 *   sqlite3 flexfit.db .schema | grep -v sqlite_sequence > tests/helpers/schema.sql
 *
 * We snapshot rather than run `drizzle-kit push` per test because push is slow
 * and needs its own config. The schema is frozen for this refactor (see
 * documents/ARCHITECTURE.md §6, D-1), so a snapshot cannot drift. If the schema
 * ever does change, regenerate this file with the command above.
 */
const DDL = readFileSync(resolve(__dirname, "./schema.sql"), "utf8");

export type TestDb = ReturnType<typeof drizzle<typeof schema>>;

/**
 * A fresh, empty, in-memory database. Nothing is shared between calls, so
 * tests cannot leak state into each other and the real flexfit.db is never
 * opened or touched.
 */
export function createTestDb(): TestDb {
  const client = createClient({ url: ":memory:" });
  const db = drizzle(client, { schema });

  for (const stmt of DDL.split(";")) {
    const trimmed = stmt.trim();
    if (trimmed) client.executeMultiple(trimmed);
  }

  return db;
}
