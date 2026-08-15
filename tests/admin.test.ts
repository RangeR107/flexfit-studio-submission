import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, hoursFromNow, type Fixture } from "./helpers/fixture";
import { callerFor } from "./helpers/caller";
import { bookings, checkins, classes, memberships, payments } from "@/db/schema";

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
// payments
// ---------------------------------------------------------------------------

describe("payments.mine / all", () => {
  it("returns the caller's payments with the plan name", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });

    const rows = await callerFor(db, fx.users.mNone).payments.mine();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ planName: "Credit Pack", status: "paid", amountCents: 350000 });
  });

  it("returns a null planName for a payment with no membership", async () => {
    await db.insert(payments).values({
      userId: fx.users.mCredits.id,
      amountCents: 5000,
      method: "cash",
      status: "paid",
    });

    const rows = await callerFor(db, fx.users.mCredits).payments.mine();
    expect(rows[0].planName).toBeNull();
  });

  it("does not leak other members' payments", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });
    expect(await callerFor(db, fx.users.mCredits).payments.mine()).toHaveLength(0);
  });

  it("payments.all returns every payment with member detail, admin only", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });

    const rows = await callerFor(db, fx.users.admin).payments.all();
    expect(rows[0]).toMatchObject({ memberName: "Noel None", memberEmail: "none@test.com" });

    await expect(callerFor(db, fx.users.trainer).payments.all()).rejects.toThrow("Admins only.");
  });

  it("honours the limit on payments.all", async () => {
    for (let i = 0; i < 5; i++) {
      await db.insert(payments).values({
        userId: fx.users.mCredits.id,
        amountCents: 1000 + i,
        method: "card",
        status: "paid",
      });
    }
    expect(await callerFor(db, fx.users.admin).payments.all({ limit: 2 })).toHaveLength(2);
  });
});

describe("payments.markPaid", () => {
  it("marks a pending payment as paid", async () => {
    const [row] = await db
      .insert(payments)
      .values({ userId: fx.users.mCredits.id, amountCents: 1000, method: "cash", status: "pending" })
      .returning();

    const updated = await callerFor(db, fx.users.admin).payments.markPaid({ id: row.id });
    expect(updated.status).toBe("paid");
  });

  it("rejects an unknown payment", async () => {
    await expect(
      callerFor(db, fx.users.admin).payments.markPaid({ id: 99999 }),
    ).rejects.toThrow("Payment not found.");
  });

  it("rejects a refunded payment", async () => {
    const [row] = await db
      .insert(payments)
      .values({ userId: fx.users.mCredits.id, amountCents: 1000, method: "card", status: "refunded" })
      .returning();

    await expect(
      callerFor(db, fx.users.admin).payments.markPaid({ id: row.id }),
    ).rejects.toThrow("Refunded payments cannot be marked paid.");
  });

  it("allows re-marking an already paid payment", async () => {
    const [row] = await db
      .insert(payments)
      .values({ userId: fx.users.mCredits.id, amountCents: 1000, method: "card", status: "paid" })
      .returning();

    const updated = await callerFor(db, fx.users.admin).payments.markPaid({ id: row.id });
    expect(updated.status).toBe("paid");
  });

  it("a refund cannot be undone by marking paid — the membership stays cancelled", async () => {
    const membership = await callerFor(db, fx.users.mNone).plans.subscribe({
      planId: fx.plans.creditPlan.id,
    });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();

    await callerFor(db, fx.users.admin).payments.refund({ id: payment!.id });

    // The guard blocks the obvious recovery path, so there is no way back.
    await expect(
      callerFor(db, fx.users.admin).payments.markPaid({ id: payment!.id }),
    ).rejects.toThrow("Refunded payments cannot be marked paid.");

    const ms = await db.select().from(memberships).where(eq(memberships.id, membership.id)).get();
    expect(ms!.status).toBe("cancelled");
  });
});

describe("payments.refund", () => {
  it("refunds a paid payment and cancels the linked membership", async () => {
    const membership = await callerFor(db, fx.users.mNone).plans.subscribe({
      planId: fx.plans.creditPlan.id,
    });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();

    const updated = await callerFor(db, fx.users.admin).payments.refund({ id: payment!.id });
    expect(updated.status).toBe("refunded");

    const ms = await db.select().from(memberships).where(eq(memberships.id, membership.id)).get();
    expect(ms!.status).toBe("cancelled");
  });

  it("BUG-23: does not restore spent credits or cancel future bookings", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });
    const booking = await callerFor(db, fx.users.mNone).bookings.book({
      classId: fx.classes.cFuture.id,
    });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();

    await callerFor(db, fx.users.admin).payments.refund({ id: payment!.id });

    const ms = await db.select().from(memberships).where(eq(memberships.userId, fx.users.mNone.id)).get();
    expect(ms!.creditsRemaining).toBe(9); // spent credit not returned

    const row = await db.select().from(bookings).where(eq(bookings.id, booking.id)).get();
    expect(row!.status).toBe("booked"); // keeps the class
  });

  it("BUG-25: the refunded member can no longer book, but the dashboard still shows the plan", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();
    await callerFor(db, fx.users.admin).payments.refund({ id: payment!.id });

    await expect(
      callerFor(db, fx.users.mNone).bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("An active membership is required to book classes.");

    const profile = await callerFor(db, fx.users.mNone).members.profile();
    expect(profile.membership).toMatchObject({ status: "cancelled", creditsRemaining: 10 });
  });

  it("rejects a payment that is not paid", async () => {
    const [row] = await db
      .insert(payments)
      .values({ userId: fx.users.mCredits.id, amountCents: 1000, method: "cash", status: "pending" })
      .returning();

    await expect(
      callerFor(db, fx.users.admin).payments.refund({ id: row.id }),
    ).rejects.toThrow("Only paid payments can be refunded.");
  });

  it("rejects double refunding", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();

    await callerFor(db, fx.users.admin).payments.refund({ id: payment!.id });
    await expect(
      callerFor(db, fx.users.admin).payments.refund({ id: payment!.id }),
    ).rejects.toThrow("Only paid payments can be refunded.");
  });

  it("rejects a trainer", async () => {
    await expect(
      callerFor(db, fx.users.trainer).payments.refund({ id: 1 }),
    ).rejects.toThrow("Admins only.");
  });
});

// ---------------------------------------------------------------------------
// admin.stats
// ---------------------------------------------------------------------------

describe("admin.stats", () => {
  it("summarises the studio", async () => {
    const stats = await callerFor(db, fx.users.admin).admin.stats();

    expect(stats).toEqual({
      totalMembers: 6, // role='member', regardless of active
      activeMemberships: 3, // active AND endDate >= today
      upcomingClasses: 6, // future and not cancelled
      revenueCents: 0,
      totalCheckins: 0,
      pendingPayments: 0,
    });
  });

  it("counts deactivated members in totalMembers", async () => {
    const before = await callerFor(db, fx.users.admin).admin.stats();
    await callerFor(db, fx.users.admin).members.setActive({
      id: fx.users.mCredits.id,
      active: false,
    });
    const after = await callerFor(db, fx.users.admin).admin.stats();
    expect(after.totalMembers).toBe(before.totalMembers);
  });

  it("excludes expired memberships from activeMemberships", async () => {
    const stats = await callerFor(db, fx.users.admin).admin.stats();
    expect(stats.activeMemberships).toBe(3); // msExpired is not counted
  });

  it("BUG-04: duplicate subscriptions inflate revenue", async () => {
    const caller = callerFor(db, fx.users.mNone);
    await caller.plans.subscribe({ planId: fx.plans.creditPlan.id });
    await caller.plans.subscribe({ planId: fx.plans.creditPlan.id });
    await caller.plans.subscribe({ planId: fx.plans.creditPlan.id });

    const stats = await callerFor(db, fx.users.admin).admin.stats();
    expect(stats.revenueCents).toBe(1050000); // three times one plan price
  });

  it("counts pending payments separately from revenue", async () => {
    await db.insert(payments).values({
      userId: fx.users.mCredits.id,
      amountCents: 9999,
      method: "cash",
      status: "pending",
    });

    const stats = await callerFor(db, fx.users.admin).admin.stats();
    expect(stats.pendingPayments).toBe(1);
    expect(stats.revenueCents).toBe(0); // pending is not revenue
  });

  it("rejects trainers and members", async () => {
    await expect(callerFor(db, fx.users.trainer).admin.stats()).rejects.toThrow("Admins only.");
    await expect(callerFor(db, fx.users.mCredits).admin.stats()).rejects.toThrow("Admins only.");
  });
});

// ---------------------------------------------------------------------------
// admin.classUtilisation  (BUG-37)
// ---------------------------------------------------------------------------

describe("admin.classUtilisation — BUG-37, uncorrelated subquery", () => {
  it("returns the SAME booked count for every class regardless of reality", async () => {
    // Give three classes genuinely different booking counts.
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    await callerFor(db, fx.users.mUnlimited).bookings.book({ classId: fx.classes.cFuture.id });
    await callerFor(db, fx.users.mInactive).bookings.book({ classId: fx.classes.cSoon.id });

    // classes.list (which has a join) sees the real numbers...
    const real = await callerFor(db, fx.users.admin).classes.list();
    const realCounts = new Map(real.map((r) => [r.id, r.booked]));
    expect(realCounts.get(fx.classes.cFuture.id)).toBe(2);
    expect(realCounts.get(fx.classes.cSoon.id)).toBe(1);
    expect(realCounts.get(fx.classes.cCostly.id)).toBe(0);

    // ...while classUtilisation (no join) returns one constant for all of them.
    const util = await callerFor(db, fx.users.admin).admin.classUtilisation({ limit: 20 });
    const distinct = new Set(util.map((r) => r.booked));
    expect(distinct.size).toBe(1);
  });

  it("derives utilisation from that constant, so percentages are wrong too", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    await callerFor(db, fx.users.mUnlimited).bookings.book({ classId: fx.classes.cFuture.id });

    const rows = await callerFor(db, fx.users.admin).admin.classUtilisation({ limit: 20 });
    const target = rows.find((r) => r.id === fx.classes.cFuture.id)!;

    // Real utilisation is 2/2 = 100%. Reported is constant/capacity.
    expect(target.utilisation).toBe(target.booked / target.capacity);
    expect(target.utilisation).not.toBe(1);
  });

  it("BUG-26: applies a limit with no ordering, so past classes are included", async () => {
    const rows = await callerFor(db, fx.users.admin).admin.classUtilisation({ limit: 20 });
    const startTimes = rows.map((r) => r.startsAt);

    expect(startTimes).toContain(hoursFromNow(-24)); // the past class
    // and the rows are not sorted by anything
    expect([...startTimes].sort()).not.toEqual(startTimes);
  });

  it("excludes cancelled classes", async () => {
    const rows = await callerFor(db, fx.users.admin).admin.classUtilisation({ limit: 20 });
    expect(rows.map((r) => r.id)).not.toContain(fx.classes.cCancelled.id);
  });

  it("defaults the limit to 10", async () => {
    for (let i = 0; i < 15; i++) {
      await db.insert(classes).values({
        name: `Filler ${i}`,
        room: "Studio A",
        capacity: 5,
        startsAt: hoursFromNow(100 + i),
      });
    }
    const rows = await callerFor(db, fx.users.admin).admin.classUtilisation();
    expect(rows).toHaveLength(10);
  });
});

// ---------------------------------------------------------------------------
// admin revenue and attendance reports
// ---------------------------------------------------------------------------

describe("admin revenue reports", () => {
  it("groups revenue by month, newest first, omitting empty months", async () => {
    await db.insert(payments).values([
      { userId: fx.users.mCredits.id, amountCents: 1000, method: "card", status: "paid", createdAt: "2026-06-01 10:00:00" },
      { userId: fx.users.mCredits.id, amountCents: 2000, method: "card", status: "paid", createdAt: "2026-08-01 10:00:00" },
      { userId: fx.users.mCredits.id, amountCents: 4000, method: "card", status: "paid", createdAt: "2026-08-05 10:00:00" },
    ]);

    const rows = await callerFor(db, fx.users.admin).admin.revenueByMonth();
    expect(rows).toEqual([
      { month: "2026-08", totalCents: 6000 },
      { month: "2026-06", totalCents: 1000 },
    ]);
  });

  it("excludes non-paid payments from revenue", async () => {
    await db.insert(payments).values([
      { userId: fx.users.mCredits.id, amountCents: 5000, method: "card", status: "pending", createdAt: "2026-08-01 10:00:00" },
      { userId: fx.users.mCredits.id, amountCents: 7000, method: "card", status: "refunded", createdAt: "2026-08-01 10:00:00" },
    ]);
    expect(await callerFor(db, fx.users.admin).admin.revenueByMonth()).toEqual([]);
  });

  it("groups by method, largest first, omitting unused methods", async () => {
    await db.insert(payments).values([
      { userId: fx.users.mCredits.id, amountCents: 1000, method: "cash", status: "paid" },
      { userId: fx.users.mCredits.id, amountCents: 5000, method: "card", status: "paid" },
      { userId: fx.users.mCredits.id, amountCents: 2000, method: "card", status: "paid" },
    ]);

    const rows = await callerFor(db, fx.users.admin).admin.revenueByMethod();
    expect(rows).toEqual([
      { method: "card", totalCents: 7000, count: 2 },
      { method: "cash", totalCents: 1000, count: 1 },
    ]);
  });

  it("counts refunds", async () => {
    expect(await callerFor(db, fx.users.admin).admin.refundCount()).toEqual({ count: 0 });

    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();
    await callerFor(db, fx.users.admin).payments.refund({ id: payment!.id });

    expect(await callerFor(db, fx.users.admin).admin.refundCount()).toEqual({ count: 1 });
  });

  it("lists memberships expiring within 14 days", async () => {
    await db.insert(memberships).values({
      userId: fx.users.mNone.id,
      planId: fx.plans.creditPlan.id,
      startDate: "2026-08-01",
      endDate: "2026-08-20", // 8 days away
      creditsRemaining: 3,
      status: "active",
    });

    const rows = await callerFor(db, fx.users.admin).admin.expiringMemberships();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      memberName: "Noel None",
      planName: "Credit Pack",
      expiresAt: "2026-08-20",
    });
  });

  it("excludes memberships expiring beyond 14 days or already expired", async () => {
    const rows = await callerFor(db, fx.users.admin).admin.expiringMemberships();
    expect(rows).toEqual([]); // fixture memberships are all outside the window
  });

  it("returns one row per membership, so duplicates appear repeatedly", async () => {
    for (let i = 0; i < 3; i++) {
      await db.insert(memberships).values({
        userId: fx.users.mNone.id,
        planId: fx.plans.creditPlan.id,
        startDate: "2026-08-01",
        endDate: "2026-08-18",
        creditsRemaining: 3,
        status: "active",
      });
    }
    const rows = await callerFor(db, fx.users.admin).admin.expiringMemberships();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.memberId)).size).toBe(1);
  });
});

describe("admin attendance reports", () => {
  it("groups check-ins per day for the last 14 days", async () => {
    await db.insert(checkins).values([
      { userId: fx.users.mCredits.id, bookingId: null, checkedInAt: "2026-08-11 10:00:00" },
      { userId: fx.users.mCredits.id, bookingId: null, checkedInAt: "2026-08-11 12:00:00" },
      { userId: fx.users.mCredits.id, bookingId: null, checkedInAt: "2026-08-10 09:00:00" },
    ]);

    const rows = await callerFor(db, fx.users.admin).admin.checkinsPerDay();
    expect(rows).toEqual([
      { date: "2026-08-11", count: 2 },
      { date: "2026-08-10", count: 1 },
    ]);
  });

  it("excludes check-ins older than 14 days", async () => {
    await db.insert(checkins).values({
      userId: fx.users.mCredits.id,
      bookingId: null,
      checkedInAt: "2026-07-01 10:00:00",
    });
    expect(await callerFor(db, fx.users.admin).admin.checkinsPerDay()).toEqual([]);
  });

  it("ranks trainers by attended bookings in the last 14 days", async () => {
    await db.insert(bookings).values([
      { classId: fx.classes.cPast.id, userId: fx.users.mNone.id, status: "attended", creditsUsed: 1 },
      { classId: fx.classes.cPast.id, userId: fx.users.mUnlimited.id, status: "attended", creditsUsed: 1 },
    ]);

    const rows = await callerFor(db, fx.users.admin).admin.topTrainers();
    expect(rows[0]).toMatchObject({ trainerName: "Trainer One", attendedCount: 3, classCount: 1 });
  });

  it("classCount counts distinct classes that had attendees, not classes taught", async () => {
    const rows = await callerFor(db, fx.users.admin).admin.topTrainers();
    // Trainer One owns several classes but only one has an attended booking.
    expect(rows[0].classCount).toBe(1);
  });

  it("lists no-shows with member and class detail", async () => {
    await db.insert(bookings).values({
      classId: fx.classes.cPast.id,
      userId: fx.users.mNone.id,
      status: "no_show",
      creditsUsed: 1,
    });

    const rows = await callerFor(db, fx.users.admin).admin.noShowList();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      memberName: "Noel None",
      className: "Power Vinyasa",
      trainerName: "Trainer One",
    });
  });

  it("returns an empty no-show list when there are none", async () => {
    expect(await callerFor(db, fx.users.admin).admin.noShowList()).toEqual([]);
  });

  it("all reports reject non-admins", async () => {
    const trainer = callerFor(db, fx.users.trainer);
    await expect(trainer.admin.revenueByMonth()).rejects.toThrow("Admins only.");
    await expect(trainer.admin.checkinsPerDay()).rejects.toThrow("Admins only.");
    await expect(trainer.admin.topTrainers()).rejects.toThrow("Admins only.");
    await expect(trainer.admin.noShowList()).rejects.toThrow("Admins only.");
    await expect(trainer.admin.expiringMemberships()).rejects.toThrow("Admins only.");
    await expect(trainer.admin.refundCount()).rejects.toThrow("Admins only.");
  });
});
