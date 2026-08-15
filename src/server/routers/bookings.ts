import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { bookings, classes, memberships } from "@/db/schema";
import { protectedProcedure } from "../trpc/procedures";
import { hoursUntil } from "@/domain/time";
import { activeMembershipFor } from "@/domain/memberships";
import { isUnlimited } from "@/domain/credits";
import { isOwnerOrStaff } from "@/domain/authorization";
import { FREE_CANCELLATION_HOURS } from "@/domain/policy";

/**
 * Member self-service only: book, cancel, my bookings, my waitlist position.
 * Front-desk/staff actions live in front-desk.ts instead — split because the
 * two halves served different audiences with zero shared code. See
 * documents/ARCHITECTURE.md.
 *
 * NOTE for anyone touching capacity logic here: `book`'s isFull check counts
 * only status='booked'. front-desk.ts's markAttended moves a booking to
 * 'attended', which drops it from that count and can silently re-open a full
 * class (BUG-05). The two procedures now live in different files — that
 * makes this interaction *less* visible, not more, so it's flagged in both
 * places.
 */
export const memberBookingProcedures = {
  mine: protectedProcedure
    .input(z.object({ includePast: z.boolean().default(false) }).default({}))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          id: bookings.id,
          status: bookings.status,
          creditsUsed: bookings.creditsUsed,
          bookedAt: bookings.bookedAt,
          classId: classes.id,
          className: classes.name,
          room: classes.room,
          startsAt: classes.startsAt,
          durationMin: classes.durationMin,
          cancelled: classes.cancelled,
        })
        .from(bookings)
        .innerJoin(classes, eq(bookings.classId, classes.id))
        .where(eq(bookings.userId, ctx.user.id))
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
        .from(bookings)
        .where(
          and(
            eq(bookings.classId, cls.id),
            eq(bookings.userId, ctx.user.id),
            inArray(bookings.status, ["booked", "waitlisted"]),
          ),
        )
        .get();

      if (existing) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "You are already on the list for this class.",
        });
      }

      const membership = await activeMembershipFor(ctx.db, ctx.user.id);
      if (!membership) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "An active membership is required to book classes.",
        });
      }

      const unlimited = isUnlimited(membership.creditsRemaining);
      if (!unlimited && membership.creditsRemaining < cls.creditCost) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Not enough class credits remaining.",
        });
      }

      // Capacity here counts status='booked' only. See the file-level note
      // above about the interaction with front-desk.ts's markAttended.
      const [{ count }] = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(bookings)
        .where(
          and(eq(bookings.classId, cls.id), eq(bookings.status, "booked")),
        );

      const isFull = Number(count) >= cls.capacity;

      const created = await ctx.db
        .insert(bookings)
        .values({
          classId: cls.id,
          userId: ctx.user.id,
          membershipId: membership.id,
          status: isFull ? "waitlisted" : "booked",
          creditsUsed: isFull ? 0 : cls.creditCost,
        })
        .returning()
        .get();

      if (!isFull && !unlimited) {
        await ctx.db
          .update(memberships)
          .set({ creditsRemaining: membership.creditsRemaining - cls.creditCost })
          .where(eq(memberships.id, membership.id));
      }

      return created;
    }),

  cancel: protectedProcedure
    .input(z.object({ bookingId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.db
        .select({ booking: bookings, cls: classes })
        .from(bookings)
        .innerJoin(classes, eq(bookings.classId, classes.id))
        .where(eq(bookings.id, input.bookingId))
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
        hoursUntil(row.cls.startsAt) >= FREE_CANCELLATION_HOURS &&
        row.booking.creditsUsed > 0;

      await ctx.db
        .update(bookings)
        .set({ status: "cancelled", cancelledAt: new Date().toISOString() })
        .where(eq(bookings.id, row.booking.id));

      if (refundable && row.booking.membershipId) {
        const ms = await ctx.db
          .select()
          .from(memberships)
          .where(eq(memberships.id, row.booking.membershipId))
          .get();

        if (ms && !isUnlimited(ms.creditsRemaining)) {
          await ctx.db
            .update(memberships)
            .set({ creditsRemaining: ms.creditsRemaining + row.booking.creditsUsed })
            .where(eq(memberships.id, ms.id));
        }
      }

      // Freeing a confirmed spot promotes the member who has waited longest.
      if (row.booking.status === "booked") {
        const next = await ctx.db
          .select()
          .from(bookings)
          .where(
            and(
              eq(bookings.classId, row.cls.id),
              eq(bookings.status, "waitlisted"),
            ),
          )
          .orderBy(asc(bookings.bookedAt))
          .get();

        if (next) {
          await ctx.db
            .update(bookings)
            .set({ status: "booked", creditsUsed: row.cls.creditCost })
            .where(eq(bookings.id, next.id));

          if (next.membershipId) {
            const ms = await ctx.db
              .select()
              .from(memberships)
              .where(eq(memberships.id, next.membershipId))
              .get();

            if (ms && !isUnlimited(ms.creditsRemaining)) {
              await ctx.db
                .update(memberships)
                .set({
                  creditsRemaining: Math.max(
                    0,
                    ms.creditsRemaining - row.cls.creditCost,
                  ),
                })
                .where(eq(memberships.id, ms.id));
            }
          }
        }
      }

      return { ok: true, refunded: refundable };
    }),

  waitlisted: protectedProcedure.query(async ({ ctx }) => {
    const waitlistedBookings = await ctx.db
      .select({
        bookingId: bookings.id,
        classId: classes.id,
        className: classes.name,
        room: classes.room,
        startsAt: classes.startsAt,
        durationMin: classes.durationMin,
        capacity: classes.capacity,
        bookedAt: bookings.bookedAt,
      })
      .from(bookings)
      .innerJoin(classes, eq(bookings.classId, classes.id))
      .where(
        and(
          eq(bookings.userId, ctx.user.id),
          eq(bookings.status, "waitlisted"),
        ),
      )
      .orderBy(asc(classes.startsAt));

    // For each waitlisted booking, calculate position in queue
    const result = await Promise.all(
      waitlistedBookings.map(async (wb) => {
        const [{ position }] = await ctx.db
          .select({ position: sql<number>`count(*)` })
          .from(bookings)
          .where(
            and(
              eq(bookings.classId, wb.classId),
              eq(bookings.status, "waitlisted"),
              sql`${bookings.bookedAt} < ${wb.bookedAt}`,
            ),
          );

        return {
          ...wb,
          position: Number(position) + 1, // +1 because we're counting those before us
        };
      }),
    );

    return result;
  }),
};
