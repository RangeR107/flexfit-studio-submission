import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, hoursFromNow, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { bookings, classes } from "@/db/schema";

let db: TestDb;
let fx: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(FROZEN_NOW);
  db = createTestDb();
  fx = await seedFixture(db);
});

afterEach(() => vi.useRealTimers());

// ---------------------------------------------------------------------------
// classes.list
// ---------------------------------------------------------------------------

describe("classes.list", () => {
  it("is readable without signing in", async () => {
    const rows = await anonCaller(db).classes.list();
    expect(rows.length).toBeGreaterThan(0);
  });

  it("excludes cancelled classes by default", async () => {
    const rows = await anonCaller(db).classes.list();
    expect(rows.map((r) => r.name)).not.toContain("Boxing Fundamentals");
  });

  it("includes cancelled classes on request", async () => {
    const rows = await anonCaller(db).classes.list({ includeCancelled: true });
    expect(rows.map((r) => r.name)).toContain("Boxing Fundamentals");
  });

  it("filters by from and to as string comparisons", async () => {
    const rows = await anonCaller(db).classes.list({ from: hoursFromNow(0) });
    expect(rows.map((r) => r.name)).not.toContain("Power Vinyasa"); // the -24h class
  });

  it("orders by start time ascending", async () => {
    const rows = await anonCaller(db).classes.list({ from: hoursFromNow(0) });
    const times = rows.map((r) => r.startsAt);
    expect([...times].sort()).toEqual(times);
  });

  it("returns trainerName from the join, null when unassigned", async () => {
    const [orphan] = await db
      .insert(classes)
      .values({
        name: "Unassigned Class",
        room: "Studio A",
        capacity: 5,
        startsAt: hoursFromNow(50),
        trainerId: null,
      })
      .returning();

    const rows = await anonCaller(db).classes.list();
    const found = rows.find((r) => r.id === orphan.id);
    expect(found!.trainerName).toBeNull();

    const assigned = rows.find((r) => r.id === fx.classes.cFuture.id);
    expect(assigned!.trainerName).toBe("Trainer One");
  });

  it("computes booked, spotsLeft and full from confirmed bookings only", async () => {
    const rows = await anonCaller(db).classes.list();
    const full = rows.find((r) => r.id === fx.classes.cFull.id)!;

    expect(full.booked).toBe(1);
    expect(full.capacity).toBe(1);
    expect(full.spotsLeft).toBe(0);
    expect(full.full).toBe(true);
  });

  it("reflects a new booking immediately", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });

    const rows = await anonCaller(db).classes.list();
    const cls = rows.find((r) => r.id === fx.classes.cFuture.id)!;
    expect(cls.booked).toBe(1);
    expect(cls.spotsLeft).toBe(1); // capacity 2
  });

  it("does not count waitlisted bookings", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFull.id });

    const rows = await anonCaller(db).classes.list();
    const cls = rows.find((r) => r.id === fx.classes.cFull.id)!;
    expect(cls.booked).toBe(1); // unchanged by the waitlist entry
  });

  it("BUG-05: check-in reduces booked and re-opens spots", async () => {
    await callerFor(db, fx.users.admin).bookings.markAttended({
      bookingId: fx.bookings.bFullSeat.id,
    });

    const rows = await anonCaller(db).classes.list();
    const cls = rows.find((r) => r.id === fx.classes.cFull.id)!;
    expect(cls.booked).toBe(0); // 'attended' is not counted
    expect(cls.spotsLeft).toBe(1);
    expect(cls.full).toBe(false); // a full class now looks empty
  });

  it("BUG-37 counterpart: this query's subquery IS correctly correlated", async () => {
    // classes.list has a leftJoin, so Drizzle qualifies column names inside the
    // correlated subquery and each class gets its own count. Contrast
    // admin.classUtilisation, which has no join and is broken.
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });

    const rows = await anonCaller(db).classes.list();
    const counts = new Map(rows.map((r) => [r.id, r.booked]));

    expect(counts.get(fx.classes.cFuture.id)).toBe(1);
    expect(counts.get(fx.classes.cFull.id)).toBe(1);
    expect(counts.get(fx.classes.cSoon.id)).toBe(0);
    expect(counts.get(fx.classes.cCostly.id)).toBe(0);
    // Distinct values prove correlation. Removing the join would flatten these.
    expect(new Set(counts.values()).size).toBeGreaterThan(1);
  });

  it("clamps spotsLeft at zero when over capacity", async () => {
    await db.update(classes).set({ capacity: 0 }).where(eq(classes.id, fx.classes.cFull.id));

    const rows = await anonCaller(db).classes.list();
    const cls = rows.find((r) => r.id === fx.classes.cFull.id)!;
    expect(cls.spotsLeft).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// classes.byId
// ---------------------------------------------------------------------------

describe("classes.byId", () => {
  it("returns the class with its roster — without signing in", async () => {
    const result = await anonCaller(db).classes.byId({ id: fx.classes.cFull.id });

    expect(result).toMatchObject({ name: "Mobility & Recovery", capacity: 1 });
    expect(result.roster).toHaveLength(1);
    // Member email addresses are exposed publicly. Recorded as current behaviour.
    expect(result.roster[0]).toMatchObject({
      memberName: "Uma Unlimited",
      memberEmail: "unlimited@test.com",
      status: "booked",
    });
  });

  it("includes cancelled bookings in the roster", async () => {
    const caller = callerFor(db, fx.users.mCredits);
    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    await caller.bookings.cancel({ bookingId: booking.id });

    const result = await anonCaller(db).classes.byId({ id: fx.classes.cFuture.id });
    expect(result.roster.map((r) => r.status)).toEqual(["cancelled"]);
  });

  it("returns an empty roster for an unbooked class", async () => {
    const result = await anonCaller(db).classes.byId({ id: fx.classes.cSoon.id });
    expect(result.roster).toEqual([]);
  });

  it("rejects an unknown id", async () => {
    await expect(anonCaller(db).classes.byId({ id: 99999 })).rejects.toThrow("Class not found.");
  });
});

// ---------------------------------------------------------------------------
// classes.create / update / cancel
// ---------------------------------------------------------------------------

describe("classes.create", () => {
  it("creates a class with defaults applied", async () => {
    const cls = await callerFor(db, fx.users.trainer).classes.create({
      name: "New Class",
      room: "Studio C",
      capacity: 12,
      startsAt: hoursFromNow(72),
    });

    expect(cls).toMatchObject({
      name: "New Class",
      durationMin: 60,
      creditCost: 1,
      cancelled: false,
      description: null,
      trainerId: null,
    });
  });

  it("accepts any string as startsAt, with no format validation", async () => {
    const cls = await callerFor(db, fx.users.admin).classes.create({
      name: "Malformed Time",
      room: "Studio C",
      capacity: 5,
      startsAt: "not-a-date",
    });
    expect(cls.startsAt).toBe("not-a-date");
  });

  it("does not verify that trainerId is a trainer, or exists", async () => {
    const cls = await callerFor(db, fx.users.admin).classes.create({
      name: "Bad Trainer",
      room: "Studio C",
      capacity: 5,
      startsAt: hoursFromNow(72),
      trainerId: fx.users.mCredits.id, // a member
    });
    expect(cls.trainerId).toBe(fx.users.mCredits.id);
  });

  it("rejects zero capacity", async () => {
    await expect(
      callerFor(db, fx.users.admin).classes.create({
        name: "Empty",
        room: "Studio C",
        capacity: 0,
        startsAt: hoursFromNow(72),
      }),
    ).rejects.toThrow();
  });

  it("allows a zero credit cost", async () => {
    const cls = await callerFor(db, fx.users.admin).classes.create({
      name: "Free Class",
      room: "Studio C",
      capacity: 5,
      startsAt: hoursFromNow(72),
      creditCost: 0,
    });
    expect(cls.creditCost).toBe(0);
  });

  it("a zero-cost class still requires an active membership to book", async () => {
    const cls = await callerFor(db, fx.users.admin).classes.create({
      name: "Free Class",
      room: "Studio C",
      capacity: 5,
      startsAt: hoursFromNow(72),
      creditCost: 0,
    });

    await expect(
      callerFor(db, fx.users.mNone).bookings.book({ classId: cls.id }),
    ).rejects.toThrow("An active membership is required to book classes.");
  });

  it("rejects a member", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).classes.create({
        name: "Nope",
        room: "Studio C",
        capacity: 5,
        startsAt: hoursFromNow(72),
      }),
    ).rejects.toThrow("Staff only.");
  });
});

describe("classes.update", () => {
  it("patches only the supplied fields", async () => {
    const updated = await callerFor(db, fx.users.trainer).classes.update({
      id: fx.classes.cFuture.id,
      room: "Studio Z",
    });
    expect(updated.room).toBe("Studio Z");
    expect(updated.name).toBe("Sunrise Yoga");
  });

  it("rejects an unknown class", async () => {
    await expect(
      callerFor(db, fx.users.admin).classes.update({ id: 99999, room: "X" }),
    ).rejects.toThrow("Class not found.");
  });

  it("allows capacity to drop below the number of confirmed bookings", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    await callerFor(db, fx.users.mUnlimited).bookings.book({ classId: fx.classes.cFuture.id });

    const updated = await callerFor(db, fx.users.admin).classes.update({
      id: fx.classes.cFuture.id,
      capacity: 1,
    });
    expect(updated.capacity).toBe(1);

    // Nobody is bumped; the class is simply over capacity.
    const rows = await anonCaller(db).classes.list();
    const cls = rows.find((r) => r.id === fx.classes.cFuture.id)!;
    expect(cls.booked).toBe(2);
    expect(cls.spotsLeft).toBe(0);
  });

  it("can move the start time with no notification to anyone booked", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    const before = (await callerFor(db, fx.users.mCredits).notifications.list()).length;

    await callerFor(db, fx.users.admin).classes.update({
      id: fx.classes.cFuture.id,
      startsAt: hoursFromNow(200),
    });

    const after = await callerFor(db, fx.users.mCredits).notifications.list();
    expect(after).toHaveLength(before); // nobody is told the class moved
  });

  it("throws when every supplied field is stripped by Zod", async () => {
    // creditCost is not in the input schema, so Zod removes it. The remaining
    // patch is empty and Drizzle rejects an empty SET clause.
    await expect(
      callerFor(db, fx.users.admin).classes.update({
        id: fx.classes.cFuture.id,
        // @ts-expect-error — not part of the input schema
        creditCost: 99,
      }),
    ).rejects.toThrow("No values to set");
  });

  it("leaves unlisted fields untouched when a valid field is also supplied", async () => {
    const updated = await callerFor(db, fx.users.admin).classes.update({
      id: fx.classes.cFuture.id,
      room: "Studio Q",
      // @ts-expect-error — silently discarded
      creditCost: 99,
    });
    expect(updated.room).toBe("Studio Q");
    expect(updated.creditCost).toBe(1); // unchanged
  });
});

describe("classes.cancel", () => {
  it("marks the class cancelled and cancels confirmed bookings", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });

    const result = await callerFor(db, fx.users.admin).classes.cancel({
      id: fx.classes.cFuture.id,
    });
    expect(result.cancelled).toBe(true);

    const rows = await db.select().from(bookings).where(eq(bookings.classId, fx.classes.cFuture.id));
    expect(rows[0].status).toBe("cancelled");
    expect(rows[0].cancelledAt).toBe(FROZEN_NOW.toISOString());
  });

  it("BUG-29: refunds nobody", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    const profileBefore = await callerFor(db, fx.users.mCredits).members.profile();
    expect(profileBefore.membership!.creditsRemaining).toBe(9);

    await callerFor(db, fx.users.admin).classes.cancel({ id: fx.classes.cFuture.id });

    const profileAfter = await callerFor(db, fx.users.mCredits).members.profile();
    expect(profileAfter.membership!.creditsRemaining).toBe(9); // credit gone for good
  });

  it("BUG-29: notifies nobody", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    const before = (await callerFor(db, fx.users.mCredits).notifications.list()).length;

    await callerFor(db, fx.users.admin).classes.cancel({ id: fx.classes.cFuture.id });

    const after = await callerFor(db, fx.users.mCredits).notifications.list();
    // The class_cancelled notification type exists but nothing ever creates it.
    expect(after).toHaveLength(before);
  });

  it("BUG-29: leaves waitlisted bookings pointing at a dead class", async () => {
    const wl = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cFull.id,
    });

    await callerFor(db, fx.users.admin).classes.cancel({ id: fx.classes.cFull.id });

    const row = await db.select().from(bookings).where(eq(bookings.id, wl.id)).get();
    expect(row!.status).toBe("waitlisted"); // untouched
  });

  it("rejects an unknown class", async () => {
    await expect(
      callerFor(db, fx.users.admin).classes.cancel({ id: 99999 }),
    ).rejects.toThrow("Class not found.");
  });

  it("rejects a trainer — admin only, unlike create and update", async () => {
    await expect(
      callerFor(db, fx.users.trainer).classes.cancel({ id: fx.classes.cFuture.id }),
    ).rejects.toThrow("Admins only.");
  });
});
