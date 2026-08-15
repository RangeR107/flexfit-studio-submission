import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, hoursFromNow, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { bookings, classes, memberships, reschedules } from "@/db/schema";

let db: TestDb;
let fx: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(FROZEN_NOW);
  db = createTestDb();
  fx = await seedFixture(db);
});

afterEach(() => vi.useRealTimers());

async function creditsOf(membershipId: number) {
  const ms = await db.select().from(memberships).where(eq(memberships.id, membershipId)).get();
  return ms!.creditsRemaining;
}

/** Adds another class sharing a name with an existing one. */
async function addClassNamed(name: string, hours: number, capacity = 5, cancelled = false) {
  const [row] = await db
    .insert(classes)
    .values({
      name,
      description: "test",
      trainerId: fx.users.trainer.id,
      room: "Studio A",
      capacity,
      startsAt: hoursFromNow(hours),
      durationMin: 60,
      creditCost: 1,
      cancelled,
    })
    .returning();
  return row;
}

// ---------------------------------------------------------------------------
// reschedules.reschedule
// ---------------------------------------------------------------------------

describe("reschedules.reschedule — happy path", () => {
  it("moves the booking, carries credits over, and charges nothing", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9);

    const result = await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });

    expect(result.ok).toBe(true);
    expect(result.newStatus).toBe("booked");
    expect(result.newBooking.classId).toBe(fx.classes.cSameName.id);
    expect(result.newBooking.creditsUsed).toBe(1); // carried over, not re-charged
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9); // unchanged
  });

  it("cancels the original booking", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });

    const row = await db.select().from(bookings).where(eq(bookings.id, original.id)).get();
    expect(row!.status).toBe("cancelled");
    expect(row!.cancelledAt).toBe(FROZEN_NOW.toISOString());
  });

  it("writes a reschedules audit row", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    const result = await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });

    const row = await db.select().from(reschedules).get();
    expect(row).toMatchObject({
      userId: fx.users.mCredits.id,
      fromBookingId: original.id,
      toBookingId: result.newBooking.id,
      fromClassId: fx.classes.cFuture.id,
      toClassId: fx.classes.cSameName.id,
    });
  });

  it("carries membershipId across to the new booking", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    const result = await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });
    expect(result.newBooking.membershipId).toBe(fx.memberships.msCredits.id);
  });
});

describe("reschedules.reschedule — gates, in order", () => {
  it("1. rejects an unknown booking", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).reschedules.reschedule({
        fromBookingId: 99999,
        toClassId: fx.classes.cSameName.id,
      }),
    ).rejects.toThrow("Booking not found.");
  });

  it("2. rejects rescheduling somebody else's booking", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).reschedules.reschedule({
        fromBookingId: fx.bookings.bFullSeat.id,
        toClassId: fx.classes.cSameName.id,
      }),
    ).rejects.toThrow("You cannot reschedule this booking.");
  });

  it("2. staff cannot reschedule on a member's behalf either", async () => {
    await expect(
      callerFor(db, fx.users.admin).reschedules.reschedule({
        fromBookingId: fx.bookings.bFullSeat.id,
        toClassId: fx.classes.cSameName.id,
      }),
    ).rejects.toThrow("You cannot reschedule this booking.");
  });

  it("3. rejects a cancelled booking", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.cancel({ bookingId: original.id });

    await expect(
      caller.reschedules.reschedule({
        fromBookingId: original.id,
        toClassId: fx.classes.cSameName.id,
      }),
    ).rejects.toThrow("This booking is no longer active.");
  });

  it("3. allows rescheduling a waitlisted booking", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const wl = await caller.bookings.book({ classId: fx.classes.cFull.id }); // waitlisted
    const target = await addClassNamed("Mobility & Recovery", 72);

    const result = await caller.reschedules.reschedule({
      fromBookingId: wl.id,
      toClassId: target.id,
    });
    expect(result.ok).toBe(true);
  });

  it("4. rejects when the original class is inside the 4 hour window", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cVerySoon.id }); // +2h
    const target = await addClassNamed("Spin 45", 48);

    await expect(
      caller.reschedules.reschedule({ fromBookingId: original.id, toClassId: target.id }),
    ).rejects.toThrow("You can only reschedule up to 4 hours before the class starts.");
  });

  it("4. allows exactly at the 4 hour boundary", async () => {
    const boundary = await addClassNamed("Boundary Class", 4);
    const [booking] = await db
      .insert(bookings)
      .values({
        classId: boundary.id,
        userId: fx.users.mCredits.id,
        membershipId: fx.memberships.msCredits.id,
        status: "booked",
        creditsUsed: 1,
      })
      .returning();
    const target = await addClassNamed("Boundary Class", 48);

    const result = await callerFor(db, fx.users.mCredits).reschedules.reschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(result.ok).toBe(true); // >= 4, not > 4
  });

  it("5. rejects an unknown target class", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    await expect(
      caller.reschedules.reschedule({ fromBookingId: original.id, toClassId: 99999 }),
    ).rejects.toThrow("Target class not found.");
  });

  it("6. rejects a target with a different name", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    await expect(
      caller.reschedules.reschedule({
        fromBookingId: original.id,
        toClassId: fx.classes.cCostly.id, // "Advanced Spin"
      }),
    ).rejects.toThrow("You can only reschedule to a class with the same name.");
  });

  it("7. rejects rescheduling onto the same class", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    await expect(
      caller.reschedules.reschedule({
        fromBookingId: original.id,
        toClassId: fx.classes.cFuture.id,
      }),
    ).rejects.toThrow("You are already booked for this class.");
  });

  it("8. rejects a target that has already started", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    const past = await addClassNamed("Sunrise Yoga", -5);

    await expect(
      caller.reschedules.reschedule({ fromBookingId: original.id, toClassId: past.id }),
    ).rejects.toThrow("This class has already started.");
  });

  it("9. rejects a cancelled target", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    const dead = await addClassNamed("Sunrise Yoga", 72, 5, true);

    await expect(
      caller.reschedules.reschedule({ fromBookingId: original.id, toClassId: dead.id }),
    ).rejects.toThrow("This class has been cancelled.");
  });

  it("10. rejects when already booked on the target", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.book({ classId: fx.classes.cSameName.id });

    await expect(
      caller.reschedules.reschedule({
        fromBookingId: original.id,
        toClassId: fx.classes.cSameName.id,
      }),
    ).rejects.toThrow("You already have an active booking for this class.");
  });

  it("requires sign-in", async () => {
    await expect(
      anonCaller(db).reschedules.reschedule({ fromBookingId: 1, toClassId: 2 }),
    ).rejects.toThrow("Sign in required.");
  });
});

describe("reschedules.reschedule — documented defects", () => {
  it("BUG-13: vacating a full class promotes nobody from its waitlist", async () => {
    // Someone waits on cFull, whose only seat is held by a booking we then move away.
    const waiter = callerFor(db, fx.users.mCredits);
    const wl = await waiter.bookings.book({ classId: fx.classes.cFull.id });
    expect(wl.status).toBe("waitlisted");

    const target = await addClassNamed("Mobility & Recovery", 72);
    await callerFor(db, fx.users.mUnlimited).reschedules.reschedule({
      fromBookingId: fx.bookings.bFullSeat.id,
      toClassId: target.id,
    });

    // The seat is now free, but the waiter was not promoted.
    const still = await db.select().from(bookings).where(eq(bookings.id, wl.id)).get();
    expect(still!.status).toBe("waitlisted");

    // Contrast: bookings.cancel would have promoted them.
  });

  it("BUG-14: rescheduling into a full class yields waitlisted with creditsUsed > 0", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    // Shrink the target and fill it.
    await db.update(classes).set({ capacity: 1 }).where(eq(classes.id, fx.classes.cSameName.id));
    await db.insert(bookings).values({
      classId: fx.classes.cSameName.id,
      userId: fx.users.mUnlimited.id,
      status: "booked",
      creditsUsed: 1,
      bookedAt: "2026-08-10 08:00:00",
    });

    const result = await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });

    expect(result.newStatus).toBe("waitlisted");
    // Everywhere else in the codebase a waitlisted row has creditsUsed === 0.
    expect(result.newBooking.creditsUsed).toBe(1);
  });

  it("BUG-14: that booking is then charged a second time on promotion", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9); // charged once

    await db.update(classes).set({ capacity: 1 }).where(eq(classes.id, fx.classes.cSameName.id));
    const [seat] = await db
      .insert(bookings)
      .values({
        classId: fx.classes.cSameName.id,
        userId: fx.users.mUnlimited.id,
        membershipId: fx.memberships.msUnlimited.id,
        status: "booked",
        creditsUsed: 1,
        bookedAt: "2026-08-10 08:00:00",
      })
      .returning();

    await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9); // still once

    // The seat holder cancels; our waitlisted row is promoted and charged again.
    await callerFor(db, fx.users.mUnlimited).bookings.cancel({ bookingId: seat.id });

    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(8); // charged twice
  });

  it("BUG-15: the 4 hour rule does not apply to the target class", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id }); // +48h
    const imminent = await addClassNamed("Sunrise Yoga", 0.5); // starts in 30 minutes

    const result = await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: imminent.id,
    });
    expect(result.ok).toBe(true);
  });

  it("BUG-17: target matching is a plain string comparison on name", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    const typo = await addClassNamed("Sunrise  Yoga", 72); // two spaces

    await expect(
      caller.reschedules.reschedule({ fromBookingId: original.id, toClassId: typo.id }),
    ).rejects.toThrow("You can only reschedule to a class with the same name.");
  });
});

// ---------------------------------------------------------------------------
// reschedules.history
// ---------------------------------------------------------------------------

describe("reschedules.history", () => {
  it("is empty for a member who has never rescheduled", async () => {
    expect(await callerFor(db, fx.users.mCredits).reschedules.history()).toEqual([]);
  });

  it("returns both sides of the move", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });

    const rows = await caller.reschedules.history();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fromClassName: "Sunrise Yoga",
      fromClassRoom: "Studio A",
      toClassName: "Sunrise Yoga",
      toClassRoom: "Studio A",
      fromClassTime: hoursFromNow(48),
      toClassTime: hoursFromNow(96),
    });
  });

  it("does not leak another member's history", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.reschedules.reschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });

    expect(await callerFor(db, fx.users.mUnlimited).reschedules.history()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// reschedules.validateReschedule  (BUG-18 — duplicate of the policy above)
// ---------------------------------------------------------------------------

describe("reschedules.validateReschedule", () => {
  it("reports a valid move with target fullness", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    const result = await caller.reschedules.validateReschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });
    expect(result).toEqual({ valid: true, targetIsFull: false });
  });

  it("flags a full target without rejecting it", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    await db.update(classes).set({ capacity: 1 }).where(eq(classes.id, fx.classes.cSameName.id));
    await db.insert(bookings).values({
      classId: fx.classes.cSameName.id,
      userId: fx.users.mUnlimited.id,
      status: "booked",
      creditsUsed: 1,
      bookedAt: "2026-08-10 08:00:00",
    });

    const result = await caller.reschedules.validateReschedule({
      fromBookingId: original.id,
      toClassId: fx.classes.cSameName.id,
    });
    expect(result).toEqual({ valid: true, targetIsFull: true });
  });

  it("BUG-18: returns reasons instead of throwing, matching reschedule's messages exactly", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    const reasonFor = async (fromBookingId: number, toClassId: number) => {
      const r = await caller.reschedules.validateReschedule({ fromBookingId, toClassId });
      return "reason" in r ? r.reason : undefined;
    };

    // Each of these strings is duplicated between the two procedures with
    // nothing keeping them in sync — that is the defect being pinned.
    expect(await reasonFor(99999, fx.classes.cSameName.id)).toBe("Booking not found.");

    expect(await reasonFor(fx.bookings.bFullSeat.id, fx.classes.cSameName.id)).toBe(
      "You cannot reschedule this booking.",
    );

    expect(await reasonFor(original.id, 99999)).toBe("Target class not found.");

    expect(await reasonFor(original.id, fx.classes.cCostly.id)).toBe(
      "You can only reschedule to a class with the same name.",
    );

    expect(await reasonFor(original.id, fx.classes.cFuture.id)).toBe(
      "You are already booked for this class.",
    );
  });

  it("reports the 4 hour rule with the same wording as the mutation", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const original = await caller.bookings.book({ classId: fx.classes.cVerySoon.id });
    const target = await addClassNamed("Spin 45", 48);

    const result = await caller.reschedules.validateReschedule({
      fromBookingId: original.id,
      toClassId: target.id,
    });
    expect(result).toEqual({
      valid: false,
      reason: "You can only reschedule up to 4 hours before the class starts.",
    });
  });
});
