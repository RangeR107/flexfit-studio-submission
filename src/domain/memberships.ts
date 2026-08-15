import { and, desc, eq, sql } from "drizzle-orm";
import { memberships } from "@/db/schema";
import type { db as Db } from "@/db";

/**
 * The one file in domain/ that imports Drizzle. "Membership eligibility" is
 * inherently a database question — there is no framework-free way to answer
 * "is this membership still active" without querying it. Kept framework-free
 * from tRPC and Next.js specifically; the database is the actual source of
 * truth this rule depends on.
 *
 * Was defined identically in bookings.ts and reschedules.ts — verified
 * byte-for-byte identical before being moved here.
 */
export async function activeMembershipFor(db: typeof Db, userId: number) {
  const today = new Date().toISOString().slice(0, 10);
  return db
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.status, "active"),
        sql`${memberships.endDate} >= ${today}`,
      ),
    )
    .orderBy(desc(memberships.endDate))
    .get();
}
