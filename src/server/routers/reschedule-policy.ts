import { and, eq, sql } from "drizzle-orm";
import { bookings, classes, type Booking, type GymClass } from "@/db/schema";
import type { db as Db } from "@/db";
import { hoursUntil } from "@/domain/time";
import { FREE_RESCHEDULE_HOURS } from "@/domain/policy";

/**
 * The ten checks shared by `reschedule` (throws) and `validateReschedule`
 * (returns). Was duplicated verbatim — same order, same messages — with
 * nothing enforcing that the two copies matched (BUG-18). Extracted here so
 * there is exactly one place that knows the reschedule policy; each caller
 * decides how to present a failure.
 */
export type RescheduleCheck =
  | {
      ok: true;
      originalBooking: Booking;
      originalClass: GymClass;
      targetClass: GymClass;
      targetIsFull: boolean;
    }
  | {
      ok: false;
      code: "NOT_FOUND" | "FORBIDDEN" | "BAD_REQUEST" | "CONFLICT";
      reason: string;
    };

export async function checkReschedule(
  db: typeof Db,
  userId: number,
  fromBookingId: number,
  toClassId: number,
): Promise<RescheduleCheck> {
  // 1. Booking exists
  const originalRow = await db
    .select({ booking: bookings, cls: classes })
    .from(bookings)
    .innerJoin(classes, eq(bookings.classId, classes.id))
    .where(eq(bookings.id, fromBookingId))
    .get();

  if (!originalRow) {
    return { ok: false, code: "NOT_FOUND", reason: "Booking not found." };
  }

  const originalBooking = originalRow.booking;
  const originalClass = originalRow.cls;

  // 2. Ownership
  if (originalBooking.userId !== userId) {
    return { ok: false, code: "FORBIDDEN", reason: "You cannot reschedule this booking." };
  }

  // 3. Booking is still active
  if (originalBooking.status !== "booked" && originalBooking.status !== "waitlisted") {
    return { ok: false, code: "BAD_REQUEST", reason: "This booking is no longer active." };
  }

  // 4. Within the reschedule window
  const hoursBeforeOriginal = hoursUntil(originalClass.startsAt);
  if (hoursBeforeOriginal < FREE_RESCHEDULE_HOURS) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: `You can only reschedule up to ${FREE_RESCHEDULE_HOURS} hours before the class starts.`,
    };
  }

  // 5. Target class exists
  const targetClass = await db.select().from(classes).where(eq(classes.id, toClassId)).get();
  if (!targetClass) {
    return { ok: false, code: "NOT_FOUND", reason: "Target class not found." };
  }

  // 6. Target has the same name
  if (targetClass.name !== originalClass.name) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: "You can only reschedule to a class with the same name.",
    };
  }

  // 7. Target is a different class
  if (targetClass.id === originalClass.id) {
    return { ok: false, code: "BAD_REQUEST", reason: "You are already booked for this class." };
  }

  // 8. Target hasn't started
  if (hoursUntil(targetClass.startsAt) <= 0) {
    return { ok: false, code: "BAD_REQUEST", reason: "This class has already started." };
  }

  // 9. Target is not cancelled
  if (targetClass.cancelled) {
    return { ok: false, code: "BAD_REQUEST", reason: "This class has been cancelled." };
  }

  // 10. No existing active booking on the target
  const existingBooking = await db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.classId, targetClass.id),
        eq(bookings.userId, userId),
        sql`${bookings.status} in ('booked', 'waitlisted')`,
      ),
    )
    .get();

  if (existingBooking) {
    return {
      ok: false,
      code: "CONFLICT",
      reason: "You already have an active booking for this class.",
    };
  }

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(bookings)
    .where(and(eq(bookings.classId, targetClass.id), eq(bookings.status, "booked")));

  const targetIsFull = Number(count) >= targetClass.capacity;

  return { ok: true, originalBooking, originalClass, targetClass, targetIsFull };
}
