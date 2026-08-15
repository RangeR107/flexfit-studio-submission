import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, hoursFromNow, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { bookings, memberships, checkins, classes } from "@/db/schema";

let db: TestDb;
let fx: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(FROZEN_NOW);
  db = createTestDb();
  fx = await seedFixture(db);
});

afterEach(() => vi.useRealTimers());

/** Current credit balance for a membership row. */
async function creditsOf(membershipId: number) {
  const ms = await db.select().from(memberships).where(eq(memberships.id, membershipId)).get();
  return ms!.creditsRemaining;
}

async function setCredits(membershipId: number, value: number) {
  await db.update(memberships).set({ creditsRemaining: value }).where(eq(memberships.id, membershipId));
}

// ---------------------------------------------------------------------------
// bookings.book
// ---------------------------------------------------------------------------

describe("bookings.book — happy path", () => {
  it("confirms a booking and deducts the class credit cost", async () => {
    const booking = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cFuture.id,
    });

    expect(booking.status).toBe("booked");
    expect(booking.creditsUsed).toBe(1);
    expect(booking.membershipId).toBe(fx.memberships.msCredits.id);
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9);
  });

  it("deducts the full creditCost for an expensive class", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cCostly.id });
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(5); // 10 - 5
  });

  it("never decrements an unlimited membership", async () => {
    const booking = await callerFor(db, fx.users.mUnlimited).bookings.book({
      classId: fx.classes.cFuture.id,
    });

    // NOTE: creditsUsed is still stamped with the class cost even though nothing
    // was deducted. This asymmetry matters for cancel() — see the refund tests.
    expect(booking.creditsUsed).toBe(1);
    expect(await creditsOf(fx.memberships.msUnlimited.id)).toBe(999);
  });

  it("allows booking a class that starts in 2 hours (no minimum lead time)", async () => {
    const booking = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cVerySoon.id,
    });
    expect(booking.status).toBe("booked");
  });
});

describe("bookings.book — gates, in order", () => {
  it("1. rejects an unknown class", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.book({ classId: 99999 }),
    ).rejects.toThrow("Class not found.");
  });

  it("2. rejects a cancelled class", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cCancelled.id }),
    ).rejects.toThrow("This class has been cancelled.");
  });

  it("3. rejects a class that has already started", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cPast.id }),
    ).rejects.toThrow("This class has already started.");
  });

  it("4. rejects a duplicate booking", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    await caller.bookings.book({ classId: fx.classes.cFuture.id });

    await expect(caller.bookings.book({ classId: fx.classes.cFuture.id })).rejects.toThrow(
      "You are already on the list for this class.",
    );
  });

  it("4. rejects a duplicate while waitlisted too", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    await caller.bookings.book({ classId: fx.classes.cFull.id }); // waitlisted

    await expect(caller.bookings.book({ classId: fx.classes.cFull.id })).rejects.toThrow(
      "You are already on the list for this class.",
    );
  });

  it("5. rejects a member with no membership", async () => {
    await expect(
      callerFor(db, fx.users.mNone).bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("An active membership is required to book classes.");
  });

  it("5. rejects a member whose membership has expired", async () => {
    await expect(
      callerFor(db, fx.users.mExpired).bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("An active membership is required to book classes.");
  });

  it("6. rejects insufficient credits", async () => {
    await setCredits(fx.memberships.msCredits.id, 2);

    await expect(
      callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cCostly.id }),
    ).rejects.toThrow("Not enough class credits remaining.");
  });

  it("6. allows booking with exactly enough credits", async () => {
    await setCredits(fx.memberships.msCredits.id, 5);

    const booking = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cCostly.id,
    });
    expect(booking.status).toBe("booked");
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(0);
  });

  it("gate order: a cancelled class is reported before a missing membership", async () => {
    // mNone has no membership AND the class is cancelled. Gate 2 wins.
    await expect(
      callerFor(db, fx.users.mNone).bookings.book({ classId: fx.classes.cCancelled.id }),
    ).rejects.toThrow("This class has been cancelled.");
  });

  it("requires sign-in", async () => {
    await expect(
      anonCaller(db).bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("Sign in required.");
  });
});

describe("bookings.book — waitlisting", () => {
  it("waitlists when the class is at capacity, charging nothing", async () => {
    const booking = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cFull.id,
    });

    expect(booking.status).toBe("waitlisted");
    expect(booking.creditsUsed).toBe(0);
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(10); // untouched
  });

  it("treats capacity as >=, so the seat count is never exceeded", async () => {
    // cFuture has capacity 2 and no bookings.
    const b1 = await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    const b2 = await callerFor(db, fx.users.mUnlimited).bookings.book({ classId: fx.classes.cFuture.id });
    const b3 = await callerFor(db, fx.users.mInactive).bookings.book({ classId: fx.classes.cFuture.id });

    expect(b1.status).toBe("booked");
    expect(b2.status).toBe("booked");
    expect(b3.status).toBe("waitlisted"); // 2 >= 2
  });

  it("BUG-06: credits are required to join a waitlist that costs nothing", async () => {
    // The credit gate runs before the capacity check, so a member who cannot
    // afford the class is refused a free waitlist place.
    await setCredits(fx.memberships.msCredits.id, 0);

    await expect(
      callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFull.id }),
    ).rejects.toThrow("Not enough class credits remaining.");
  });
});

describe("bookings.book — documented defects", () => {
  it("BUG-05: checking a member in re-opens a full class", async () => {
    // cFull: capacity 1, seat held by mUnlimited (fx.bookings.bFullSeat).
    await expect(
      callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFull.id }),
    ).resolves.toMatchObject({ status: "waitlisted" });

    // Staff check the seat-holder in: booked -> attended.
    await callerFor(db, fx.users.admin).bookings.markAttended({
      bookingId: fx.bookings.bFullSeat.id,
    });

    // Capacity counts only status='booked', so the class now looks empty.
    const next = await callerFor(db, fx.users.mInactive).bookings.book({
      classId: fx.classes.cFull.id,
    });
    expect(next.status).toBe("booked"); // over capacity
  });

  it("BUG-11: a deactivated user with a live session can still book", async () => {
    expect(fx.users.mInactive.active).toBe(false);

    const booking = await callerFor(db, fx.users.mInactive).bookings.book({
      classId: fx.classes.cFuture.id,
    });
    expect(booking.status).toBe("booked");
  });

  it("a cancelled booking does not block rebooking the same class", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const first = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.cancel({ bookingId: first.id });

    const second = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    expect(second.status).toBe("booked");
    expect(second.id).not.toBe(first.id);
  });

  it("picks the membership with the latest endDate when several exist", async () => {
    // A second, longer membership with a distinct balance.
    const [longer] = await db
      .insert(memberships)
      .values({
        userId: fx.users.mCredits.id,
        planId: fx.plans.creditPlan.id,
        startDate: "2026-08-12",
        endDate: "2027-08-12",
        creditsRemaining: 4,
        status: "active",
      })
      .returning();

    const booking = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cFuture.id,
    });

    expect(booking.membershipId).toBe(longer.id);
    expect(await creditsOf(longer.id)).toBe(3);
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(10); // untouched
  });
});

// ---------------------------------------------------------------------------
// bookings.cancel
// ---------------------------------------------------------------------------

describe("bookings.cancel — refunds", () => {
  it("refunds credits when cancelling more than 12 hours ahead", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id }); // +48h
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9);

    const result = await caller.bookings.cancel({ bookingId: booking.id });

    expect(result).toEqual({ ok: true, refunded: true });
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(10);
  });

  it("forfeits credits when cancelling inside the 12 hour window", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const booking = await caller.bookings.book({ classId: fx.classes.cSoon.id }); // +6h
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9);

    const result = await caller.bookings.cancel({ bookingId: booking.id });

    expect(result).toEqual({ ok: true, refunded: false });
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9); // not returned
  });

  it("stamps status and cancelledAt", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.cancel({ bookingId: booking.id });

    const row = await db.select().from(bookings).where(eq(bookings.id, booking.id)).get();
    expect(row!.status).toBe("cancelled");
    expect(row!.cancelledAt).toBe(FROZEN_NOW.toISOString());
  });

  it("reports refunded:true for an unlimited member but returns no credits", async () => {
    // creditsUsed is stamped as 1 on an unlimited booking, so `refundable` is
    // true, but the 999 guard blocks the actual write. The boolean therefore
    // over-reports. Characterised here as-is.
    const caller = callerFor(db, fx.users.mUnlimited);
    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id });

    const result = await caller.bookings.cancel({ bookingId: booking.id });

    expect(result).toEqual({ ok: true, refunded: true });
    expect(await creditsOf(fx.memberships.msUnlimited.id)).toBe(999);
  });

  it("reports refunded:false when cancelling a waitlisted booking", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const wl = await caller.bookings.book({ classId: fx.classes.cFull.id });
    expect(wl.creditsUsed).toBe(0);

    const result = await caller.bookings.cancel({ bookingId: wl.id });
    expect(result).toEqual({ ok: true, refunded: false });
  });
});

describe("bookings.cancel — permissions and state", () => {
  it("rejects an unknown booking", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.cancel({ bookingId: 99999 }),
    ).rejects.toThrow("Booking not found.");
  });

  it("rejects a member cancelling somebody else's booking", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.cancel({ bookingId: fx.bookings.bFullSeat.id }),
    ).rejects.toThrow("You cannot cancel this booking.");
  });

  it("allows an admin to cancel any booking", async () => {
    const result = await callerFor(db, fx.users.admin).bookings.cancel({
      bookingId: fx.bookings.bFullSeat.id,
    });
    expect(result.ok).toBe(true);
  });

  it("allows a trainer to cancel any booking", async () => {
    const result = await callerFor(db, fx.users.trainer).bookings.cancel({
      bookingId: fx.bookings.bFullSeat.id,
    });
    expect(result.ok).toBe(true);
  });

  it("rejects cancelling an already-cancelled booking", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.cancel({ bookingId: booking.id });

    await expect(caller.bookings.cancel({ bookingId: booking.id })).rejects.toThrow(
      "This booking is no longer active.",
    );
  });

  it("rejects cancelling an attended booking", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.cancel({
        bookingId: fx.bookings.bPastAttended.id,
      }),
    ).rejects.toThrow("This booking is no longer active.");
  });

  it("staff cancelling late still forfeits the member's credits", async () => {
    const member = callerFor(db, fx.users.mCredits);
    const booking = await member.bookings.book({ classId: fx.classes.cSoon.id }); // +6h

    const result = await callerFor(db, fx.users.admin).bookings.cancel({ bookingId: booking.id });
    expect(result.refunded).toBe(false);
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9);
  });
});

describe("bookings.cancel — waitlist promotion", () => {
  it("promotes the next waitlisted member and charges them", async () => {
    const waiter = callerFor(db, fx.users.mCredits);
    const wl = await waiter.bookings.book({ classId: fx.classes.cFull.id });
    expect(wl.status).toBe("waitlisted");
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(10);

    // The seat holder cancels.
    await callerFor(db, fx.users.mUnlimited).bookings.cancel({
      bookingId: fx.bookings.bFullSeat.id,
    });

    const promoted = await db.select().from(bookings).where(eq(bookings.id, wl.id)).get();
    expect(promoted!.status).toBe("booked");
    expect(promoted!.creditsUsed).toBe(1);
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9); // charged on promotion
  });

  it("does not promote anyone when a waitlisted booking is cancelled", async () => {
    const waiter = callerFor(db, fx.users.mCredits);
    const wl = await waiter.bookings.book({ classId: fx.classes.cFull.id });

    // A second person joins the queue behind them.
    await db.insert(bookings).values({
      classId: fx.classes.cFull.id,
      userId: fx.users.mInactive.id,
      membershipId: fx.memberships.msInactive.id,
      status: "waitlisted",
      creditsUsed: 0,
      bookedAt: "2026-08-11 10:00:00",
    });

    await waiter.bookings.cancel({ bookingId: wl.id });

    const rows = await db.select().from(bookings).where(eq(bookings.classId, fx.classes.cFull.id));
    const stillWaiting = rows.filter((r) => r.status === "waitlisted");
    expect(stillWaiting).toHaveLength(1); // nobody promoted
  });

  it("BUG-07: promotion charges without checking affordability, clamping at zero", async () => {
    // A member with 1 credit joins the waitlist of a 5-credit class.
    const [costlyMs] = await db
      .insert(memberships)
      .values({
        userId: fx.users.mNone.id,
        planId: fx.plans.creditPlan.id,
        startDate: "2026-08-01",
        endDate: "2026-12-01",
        creditsRemaining: 10,
        status: "active",
      })
      .returning();

    // Fill cCostly (capacity 5) so the next booking waitlists.
    for (const u of [fx.users.mCredits, fx.users.mUnlimited, fx.users.mInactive]) {
      await db.insert(bookings).values({
        classId: fx.classes.cCostly.id,
        userId: u.id,
        status: "booked",
        creditsUsed: 5,
        bookedAt: "2026-08-10 08:00:00",
      });
    }
    await db
      .update(classes)
      .set({ capacity: 3 })
      .where(eq(classes.id, fx.classes.cCostly.id));

    const waitlisted = await callerFor(db, fx.users.mNone).bookings.book({
      classId: fx.classes.cCostly.id,
    });
    expect(waitlisted.status).toBe("waitlisted");

    // Drop them below the class cost, then free a seat.
    await setCredits(costlyMs.id, 1);
    const seat = await db
      .select()
      .from(bookings)
      .where(eq(bookings.classId, fx.classes.cCostly.id))
      .get();
    await callerFor(db, fx.users.admin).bookings.cancel({ bookingId: seat!.id });

    const promoted = await db.select().from(bookings).where(eq(bookings.id, waitlisted.id)).get();
    expect(promoted!.status).toBe("booked"); // promoted anyway
    expect(await creditsOf(costlyMs.id)).toBe(0); // 1 - 5 clamped to 0, not -4
  });

  it("BUG-09: promotion ignores whether the member's membership is still valid", async () => {
    const waiter = callerFor(db, fx.users.mCredits);
    const wl = await waiter.bookings.book({ classId: fx.classes.cFull.id });
    expect(wl.status).toBe("waitlisted");

    // Their membership lapses while they wait — booking would now be refused.
    await db
      .update(memberships)
      .set({ status: "expired" })
      .where(eq(memberships.id, fx.memberships.msCredits.id));

    await expect(
      waiter.bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("An active membership is required to book classes.");

    // A seat frees up. Promotion checks neither status nor expiry.
    await callerFor(db, fx.users.mUnlimited).bookings.cancel({
      bookingId: fx.bookings.bFullSeat.id,
    });

    const promoted = await db.select().from(bookings).where(eq(bookings.id, wl.id)).get();
    expect(promoted!.status).toBe("booked"); // confirmed on a lapsed membership
    expect(await creditsOf(fx.memberships.msCredits.id)).toBe(9); // and charged
  });

  it("BUG-08: promotion creates no notification", async () => {
    const waiter = callerFor(db, fx.users.mCredits);
    await waiter.bookings.book({ classId: fx.classes.cFull.id });

    const before = await callerFor(db, fx.users.mCredits).notifications.list();

    await callerFor(db, fx.users.mUnlimited).bookings.cancel({
      bookingId: fx.bookings.bFullSeat.id,
    });

    const after = await callerFor(db, fx.users.mCredits).notifications.list();
    expect(after.length).toBe(before.length); // silence
  });
});

// ---------------------------------------------------------------------------
// bookings.mine
// ---------------------------------------------------------------------------

describe("bookings.mine", () => {
  it("returns upcoming bookings joined to class detail", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    await caller.bookings.book({ classId: fx.classes.cFuture.id });

    const rows = await caller.bookings.mine();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      className: "Sunrise Yoga",
      room: "Studio A",
      status: "booked",
      durationMin: 60,
    });
  });

  it("excludes past classes by default and includes them on request", async () => {
    const caller = callerFor(db, fx.users.mCredits);

    expect(await caller.bookings.mine()).toHaveLength(0); // bPastAttended is in the past
    expect(await caller.bookings.mine({ includePast: true })).toHaveLength(1);
  });

  it("BUG-10: cancelled bookings are still returned for future classes", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.cancel({ bookingId: booking.id });

    const rows = await caller.bookings.mine();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("cancelled"); // shown under "Upcoming bookings"
  });

  it("orders by class start time ascending", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    await caller.bookings.book({ classId: fx.classes.cSameName.id }); // +96h
    await caller.bookings.book({ classId: fx.classes.cSoon.id }); // +6h
    await caller.bookings.book({ classId: fx.classes.cFuture.id }); // +48h

    const rows = await caller.bookings.mine();
    expect(rows.map((r) => r.startsAt)).toEqual([
      hoursFromNow(6),
      hoursFromNow(48),
      hoursFromNow(96),
    ]);
  });
});

// ---------------------------------------------------------------------------
// bookings.markAttended
// ---------------------------------------------------------------------------

describe("bookings.markAttended", () => {
  it("marks attended and writes a check-in with the given source", async () => {
    const result = await callerFor(db, fx.users.admin).bookings.markAttended({
      bookingId: fx.bookings.bFullSeat.id,
      source: "kiosk",
    });
    expect(result).toEqual({ ok: true });

    const row = await db.select().from(bookings).where(eq(bookings.id, fx.bookings.bFullSeat.id)).get();
    expect(row!.status).toBe("attended");

    const ci = await db.select().from(checkins).where(eq(checkins.bookingId, fx.bookings.bFullSeat.id)).get();
    expect(ci!.source).toBe("kiosk");
    expect(ci!.userId).toBe(fx.users.mUnlimited.id);
  });

  it("defaults the source to front_desk", async () => {
    await callerFor(db, fx.users.admin).bookings.markAttended({
      bookingId: fx.bookings.bFullSeat.id,
    });
    const ci = await db.select().from(checkins).where(eq(checkins.bookingId, fx.bookings.bFullSeat.id)).get();
    expect(ci!.source).toBe("front_desk");
  });

  it("rejects an unknown booking", async () => {
    await expect(
      callerFor(db, fx.users.admin).bookings.markAttended({ bookingId: 99999 }),
    ).rejects.toThrow("Booking not found.");
  });

  it("rejects a waitlisted booking", async () => {
    const wl = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cFull.id,
    });

    await expect(
      callerFor(db, fx.users.admin).bookings.markAttended({ bookingId: wl.id }),
    ).rejects.toThrow("Only confirmed bookings can be checked in.");
  });

  it("rejects a member (staff only)", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.markAttended({ bookingId: fx.bookings.bFullSeat.id }),
    ).rejects.toThrow("Staff only.");
  });

  it("BUG-30: accepts a class far in the future, with no time window", async () => {
    const booking = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cSameName.id, // +96h
    });

    await expect(
      callerFor(db, fx.users.admin).bookings.markAttended({ bookingId: booking.id }),
    ).resolves.toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// bookings.waitlisted
// ---------------------------------------------------------------------------

describe("bookings.waitlisted", () => {
  it("returns waitlisted bookings with a queue position", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    await caller.bookings.book({ classId: fx.classes.cFull.id });

    const rows = await caller.bookings.waitlisted();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ className: "Mobility & Recovery", position: 1 });
  });

  it("excludes confirmed bookings", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    await caller.bookings.book({ classId: fx.classes.cFuture.id }); // booked

    expect(await caller.bookings.waitlisted()).toHaveLength(0);
  });

  it("counts earlier waiters when bookedAt values differ", async () => {
    // Two people ahead, with explicit distinct timestamps.
    for (const [u, at] of [
      [fx.users.mUnlimited, "2026-08-11 08:00:00"],
      [fx.users.mInactive, "2026-08-11 09:00:00"],
    ] as const) {
      await db.insert(bookings).values({
        classId: fx.classes.cFull.id,
        userId: u.id,
        status: "waitlisted",
        creditsUsed: 0,
        bookedAt: at,
      });
    }
    await db.insert(bookings).values({
      classId: fx.classes.cFull.id,
      userId: fx.users.mCredits.id,
      status: "waitlisted",
      creditsUsed: 0,
      bookedAt: "2026-08-11 10:00:00",
    });

    const rows = await callerFor(db, fx.users.mCredits).bookings.waitlisted();
    expect(rows[0].position).toBe(3);
  });

  it("BUG-12: identical bookedAt values make everyone position 1", async () => {
    const tied = "2026-08-11 10:00:00";
    for (const u of [fx.users.mUnlimited, fx.users.mInactive, fx.users.mCredits]) {
      await db.insert(bookings).values({
        classId: fx.classes.cFull.id,
        userId: u.id,
        status: "waitlisted",
        creditsUsed: 0,
        bookedAt: tied,
      });
    }

    for (const u of [fx.users.mUnlimited, fx.users.mInactive, fx.users.mCredits]) {
      const rows = await callerFor(db, u).bookings.waitlisted();
      expect(rows[0].position).toBe(1); // all three claim first place
    }
  });
});

// ---------------------------------------------------------------------------
// bookings.rosterFor / upcomingForMember / checkinCountFor
// ---------------------------------------------------------------------------

describe("bookings.rosterFor", () => {
  it("lists every booking on the class including cancelled ones", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.cancel({ bookingId: booking.id });

    const roster = await callerFor(db, fx.users.trainer).bookings.rosterFor({
      classId: fx.classes.cFuture.id,
    });

    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({
      status: "cancelled",
      memberName: "Cora Credits",
      memberEmail: "credits@test.com",
    });
  });

  it("rejects a member", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.rosterFor({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("Staff only.");
  });
});

describe("bookings.upcomingForMember", () => {
  it("returns confirmed bookings inside the default 2 hour window", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cVerySoon.id }); // +2h

    const rows = await callerFor(db, fx.users.admin).bookings.upcomingForMember({
      userId: fx.users.mCredits.id,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ className: "Spin 45", trainerName: "Trainer Two" });
  });

  it("excludes classes beyond the window", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cSoon.id }); // +6h

    const rows = await callerFor(db, fx.users.admin).bookings.upcomingForMember({
      userId: fx.users.mCredits.id,
    });
    expect(rows).toHaveLength(0);
  });

  it("honours a custom hoursAhead", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cSoon.id }); // +6h

    const rows = await callerFor(db, fx.users.admin).bookings.upcomingForMember({
      userId: fx.users.mCredits.id,
      hoursAhead: 8,
    });
    expect(rows).toHaveLength(1);
  });

  it("excludes waitlisted bookings", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFull.id });

    const rows = await callerFor(db, fx.users.admin).bookings.upcomingForMember({
      userId: fx.users.mCredits.id,
      hoursAhead: 72,
    });
    expect(rows).toHaveLength(0);
  });
});

describe("bookings.checkinCountFor", () => {
  it("counts check-ins linked through a booking", async () => {
    await callerFor(db, fx.users.admin).bookings.markAttended({
      bookingId: fx.bookings.bFullSeat.id,
    });

    const result = await callerFor(db, fx.users.trainer).bookings.checkinCountFor({
      classId: fx.classes.cFull.id,
    });
    expect(result).toEqual({ count: 1 });
  });

  it("returns zero for a class with no check-ins", async () => {
    const result = await callerFor(db, fx.users.trainer).bookings.checkinCountFor({
      classId: fx.classes.cFuture.id,
    });
    expect(result).toEqual({ count: 0 });
  });

  it("BUG-20: cannot see check-ins written with a null bookingId", async () => {
    await db.insert(checkins).values({ userId: fx.users.mCorp.id, bookingId: null });

    const result = await callerFor(db, fx.users.trainer).bookings.checkinCountFor({
      classId: fx.classes.cFull.id,
    });
    expect(result).toEqual({ count: 0 }); // the orphan row is invisible
  });
});
