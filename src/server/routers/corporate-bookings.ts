import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { corporateBookings, classes, companies, companyMembers } from "@/db/schema";
import { protectedProcedure } from "../trpc/procedures";
import { hoursUntil } from "@/domain/time";
import { isOwnerOrStaff } from "@/domain/authorization";
import { CORPORATE_FREE_CANCELLATION_HOURS } from "@/domain/policy";

/**
 * Member self-service for the corporate credit-pool booking engine. Staff
 * actions live in corporate-front-desk.ts instead — same audience split as
 * bookings.ts/front-desk.ts (Module 6).
 *
 * Deliberately NOT merged with the personal bookings.ts, despite the
 * near-identical shape. Four verified behavioural divergences: this
 * engine's cancellation window is 24h vs 12h, there is no "unlimited"
 * credits concept, promotion here refuses to overdraw the pool (personal
 * promotion has no such check), and check-ins here are written with a null
 * bookingId. See documents/ARCHITECTURE.md (§6) and the "KEY DIVERGENCE" test in
 * tests/corporate.test.ts.
 *
 * No screen in the app calls any procedure in this file (BUG-21) — it's
 * still split by audience for consistency with bookings.ts, and because it
 * is cheaper to do now, with full test coverage, than whenever the
 * corporate UI eventually gets built.
 */
async function getCompanyForMember(
  db: typeof import("@/db").db,
  userId: number,
) {
  return db
    .select()
    .from(companyMembers)
    .innerJoin(companies, eq(companyMembers.companyId, companies.id))
    .where(
      and(
        eq(companyMembers.userId, userId),
        eq(companies.active, true),
      ),
    )
    .get();
}

export const memberCorporateBookingProcedures = {
  mine: protectedProcedure
    .input(z.object({ includePast: z.boolean().default(false) }).default({}))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          id: corporateBookings.id,
          status: corporateBookings.status,
          creditsUsed: corporateBookings.creditsUsed,
          bookedAt: corporateBookings.bookedAt,
          classId: classes.id,
          className: classes.name,
          room: classes.room,
          startsAt: classes.startsAt,
          durationMin: classes.durationMin,
          cancelled: classes.cancelled,
          companyName: companies.name,
        })
        .from(corporateBookings)
        .innerJoin(classes, eq(corporateBookings.classId, classes.id))
        .innerJoin(companies, eq(corporateBookings.companyId, companies.id))
        .where(eq(corporateBookings.userId, ctx.user.id))
        .orderBy(asc(classes.startsAt));

      const now = new Date();
      return rows.filter((r) =>
        input.includePast ? true : new Date(r.startsAt) >= now,
      );
    }),

  book: protectedProcedure
    .input(z.object({ classId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const cls = await ctx.db
        .select()
        .from(classes)
        .where(eq(classes.id, input.classId))
        .get();

      if (!cls) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Class not found." });
      }
      if (cls.cancelled) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This class has been cancelled.",
        });
      }
      if (hoursUntil(cls.startsAt) <= 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This class has already started.",
        });
      }

      const existing = await ctx.db
        .select()
        .from(corporateBookings)
        .where(
          and(
            eq(corporateBookings.classId, cls.id),
            eq(corporateBookings.userId, ctx.user.id),
            inArray(corporateBookings.status, ["booked", "waitlisted"]),
          ),
        )
        .get();

      if (existing) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "You are already on the list for this class.",
        });
      }

      const companyRow = await getCompanyForMember(ctx.db, ctx.user.id);
      if (!companyRow) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You are not linked to an active company.",
        });
      }

      const company = companyRow.companies;
      if (company.creditPoolBalance < cls.creditCost) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Your company does not have enough credits.",
        });
      }

      const [{ count }] = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(corporateBookings)
        .where(
          and(
            eq(corporateBookings.classId, cls.id),
            eq(corporateBookings.status, "booked"),
          ),
        );

      const isFull = Number(count) >= cls.capacity;

      const created = await ctx.db
        .insert(corporateBookings)
        .values({
          classId: cls.id,
          userId: ctx.user.id,
          companyId: company.id,
          status: isFull ? "waitlisted" : "booked",
          creditsUsed: isFull ? 0 : cls.creditCost,
        })
        .returning()
        .get();

      if (!isFull) {
        await ctx.db
          .update(companies)
          .set({
            creditPoolBalance: company.creditPoolBalance - cls.creditCost,
          })
          .where(eq(companies.id, company.id));
      }

      return created;
    }),

  cancel: protectedProcedure
    .input(z.object({ bookingId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.db
        .select({ booking: corporateBookings, cls: classes })
        .from(corporateBookings)
        .innerJoin(classes, eq(corporateBookings.classId, classes.id))
        .where(eq(corporateBookings.id, input.bookingId))
        .get();

      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Booking not found." });
      }

      if (!isOwnerOrStaff(ctx.user, row.booking.userId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You cannot cancel this booking.",
        });
      }

      if (row.booking.status !== "booked" && row.booking.status !== "waitlisted") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This booking is no longer active.",
        });
      }

      const refundable =
        hoursUntil(row.cls.startsAt) >= CORPORATE_FREE_CANCELLATION_HOURS &&
        row.booking.creditsUsed > 0;

      await ctx.db
        .update(corporateBookings)
        .set({ status: "cancelled", cancelledAt: new Date().toISOString() })
        .where(eq(corporateBookings.id, row.booking.id));

      if (refundable) {
        const company = await ctx.db
          .select()
          .from(companies)
          .where(eq(companies.id, row.booking.companyId))
          .get();

        if (company) {
          await ctx.db
            .update(companies)
            .set({
              creditPoolBalance:
                company.creditPoolBalance + row.booking.creditsUsed,
            })
            .where(eq(companies.id, company.id));
        }
      }

      // Freeing a confirmed spot promotes the member who has waited longest.
      if (row.booking.status === "booked") {
        const next = await ctx.db
          .select()
          .from(corporateBookings)
          .where(
            and(
              eq(corporateBookings.classId, row.cls.id),
              eq(corporateBookings.status, "waitlisted"),
            ),
          )
          .orderBy(asc(corporateBookings.bookedAt))
          .get();

        if (next) {
          await ctx.db
            .update(corporateBookings)
            .set({ status: "booked", creditsUsed: row.cls.creditCost })
            .where(eq(corporateBookings.id, next.id));

          const company = await ctx.db
            .select()
            .from(companies)
            .where(eq(companies.id, next.companyId))
            .get();

          // KEY DIVERGENCE from bookings.ts: refuses to overdraw the pool,
          // rather than deducting-and-clamping. If the pool can't afford it,
          // the member is still promoted, just free. See documents/ARCHITECTURE.md §6.
          if (company && company.creditPoolBalance >= row.cls.creditCost) {
            await ctx.db
              .update(companies)
              .set({
                creditPoolBalance: Math.max(
                  0,
                  company.creditPoolBalance - row.cls.creditCost,
                ),
              })
              .where(eq(companies.id, company.id));
          }
        }
      }

      return { ok: true, refunded: refundable };
    }),
};
