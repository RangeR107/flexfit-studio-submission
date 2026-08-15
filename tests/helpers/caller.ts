import { appRouter } from "@/server/routers/_app";
import type { Context } from "@/server/trpc/context";
import type { User } from "@/db/schema";
import type { TestDb } from "./testDb";

/**
 * Calls tRPC procedures directly, in-process — no HTTP, no Next.js server.
 *
 * `createCaller` is tRPC's own testing entry point: you hand it a context
 * object and get back something shaped exactly like the router, where each
 * procedure is a plain async function. Every auth check, Zod input check and
 * business rule still runs, because those live in the procedure itself.
 *
 * We build the context by hand instead of using the app's `createContext`,
 * because that one reads a cookie via next/headers, which only exists during a
 * real HTTP request.
 */
export function callerFor(db: TestDb, user: User | null, token = "test-token") {
  const ctx: Context = {
    // The test database is structurally the same Drizzle instance, built over
    // an in-memory client rather than the file.
    db: db as unknown as Context["db"],
    user,
    token: user ? token : undefined,
  };
  return appRouter.createCaller(ctx);
}

/** A caller for a signed-out visitor. */
export function anonCaller(db: TestDb) {
  return callerFor(db, null);
}

export type Caller = ReturnType<typeof callerFor>;
