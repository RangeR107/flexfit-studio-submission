import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { memberships, membershipPlans, payments } from "@/db/schema";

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
// plans.list
// ---------------------------------------------------------------------------

describe("plans.list", () => {
  it("returns only active plans by default, to anyone", async () => {
    const plans = await anonCaller(db).plans.list();
    expect(plans.map((p) => p.name)).toEqual(["Credit Pack", "Unlimited Monthly"]);
  });

  it("includes retired plans on request", async () => {
    const plans = await anonCaller(db).plans.list({ includeInactive: true });
    expect(plans.map((p) => p.name)).toEqual(["Credit Pack", "Unlimited Monthly", "Retired Plan"]);
  });

  it("returns every plan column", async () => {
    const [plan] = await anonCaller(db).plans.list();
    expect(plan).toMatchObject({
      name: "Credit Pack",
      priceCents: 350000,
      durationDays: 90,
      classCredits: 10,
      active: true,
    });
  });
});

// ---------------------------------------------------------------------------
// plans.subscribe
// ---------------------------------------------------------------------------

describe("plans.subscribe", () => {
  it("creates an active membership dated from today", async () => {
    const membership = await callerFor(db, fx.users.mNone).plans.subscribe({
      planId: fx.plans.creditPlan.id,
    });

    expect(membership).toMatchObject({
      userId: fx.users.mNone.id,
      planId: fx.plans.creditPlan.id,
      startDate: "2026-08-12",
      creditsRemaining: 10,
      status: "active",
    });
  });

  it("sets endDate to today plus the plan duration", async () => {
    const membership = await callerFor(db, fx.users.mNone).plans.subscribe({
      planId: fx.plans.unlimitedPlan.id, // 30 days
    });
    expect(membership.endDate).toBe("2026-09-11");
  });

  it("grants the plan's credits verbatim, including the 999 unlimited marker", async () => {
    const membership = await callerFor(db, fx.users.mNone).plans.subscribe({
      planId: fx.plans.unlimitedPlan.id,
    });
    expect(membership.creditsRemaining).toBe(999);
  });

  it("BUG-24: records the payment as paid immediately, with no money taken", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({
      planId: fx.plans.creditPlan.id,
      method: "cash",
    });

    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();
    expect(payment).toMatchObject({
      status: "paid", // even for cash, which nobody has handed over
      method: "cash",
      amountCents: 350000,
    });
    expect(payment!.reference).toMatch(/^PAY-\d+$/);
  });

  it("defaults the payment method to card", async () => {
    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();
    expect(payment!.method).toBe("card");
  });

  it("links the payment to the new membership", async () => {
    const membership = await callerFor(db, fx.users.mNone).plans.subscribe({
      planId: fx.plans.creditPlan.id,
    });
    const payment = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id)).get();
    expect(payment!.membershipId).toBe(membership.id);
  });

  it("rejects an unknown plan", async () => {
    await expect(
      callerFor(db, fx.users.mNone).plans.subscribe({ planId: 99999 }),
    ).rejects.toThrow("Plan not found.");
  });

  it("rejects a retired plan", async () => {
    await expect(
      callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.retiredPlan.id }),
    ).rejects.toThrow("This plan is no longer available.");
  });

  it("requires sign-in", async () => {
    await expect(
      anonCaller(db).plans.subscribe({ planId: fx.plans.creditPlan.id }),
    ).rejects.toThrow("Sign in required.");
  });
});

describe("plans.subscribe — documented defects", () => {
  it("BUG-04: creates a new membership every time, with no duplicate check", async () => {
    const caller = callerFor(db, fx.users.mNone);
    await caller.plans.subscribe({ planId: fx.plans.creditPlan.id });
    await caller.plans.subscribe({ planId: fx.plans.creditPlan.id });
    await caller.plans.subscribe({ planId: fx.plans.unlimitedPlan.id });

    const rows = await db.select().from(memberships).where(eq(memberships.userId, fx.users.mNone.id));
    expect(rows).toHaveLength(3);

    const pays = await db.select().from(payments).where(eq(payments.userId, fx.users.mNone.id));
    expect(pays).toHaveLength(3); // all marked paid, inflating revenue
  });

  it("BUG-04: a shorter plan bought later is masked by the longer one", async () => {
    const caller = callerFor(db, fx.users.mNone);
    await caller.plans.subscribe({ planId: fx.plans.creditPlan.id }); // 90 days
    await caller.plans.subscribe({ planId: fx.plans.unlimitedPlan.id }); // 30 days

    const profile = await caller.members.profile();
    expect(profile.membership).toMatchObject({ planName: "Credit Pack" }); // the 90-day one
  });

  it("BUG-04: staff can subscribe too — it is not restricted to members", async () => {
    const membership = await callerFor(db, fx.users.admin).plans.subscribe({
      planId: fx.plans.creditPlan.id,
    });
    expect(membership.userId).toBe(fx.users.admin.id);
  });

  it("a fresh subscription lets a previously blocked member book", async () => {
    await expect(
      callerFor(db, fx.users.mNone).bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("An active membership is required to book classes.");

    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: fx.plans.creditPlan.id });

    const booking = await callerFor(db, fx.users.mNone).bookings.book({
      classId: fx.classes.cFuture.id,
    });
    expect(booking.status).toBe("booked");
  });
});

// ---------------------------------------------------------------------------
// plans.create / setActive
// ---------------------------------------------------------------------------

describe("plans.create", () => {
  it("creates an active plan", async () => {
    const plan = await callerFor(db, fx.users.admin).plans.create({
      name: "Weekly Pass",
      description: "Seven days.",
      priceCents: 90000,
      durationDays: 7,
      classCredits: 3,
    });

    expect(plan).toMatchObject({ name: "Weekly Pass", active: true, classCredits: 3 });
  });

  it("defaults classCredits to zero and description to null", async () => {
    const plan = await callerFor(db, fx.users.admin).plans.create({
      name: "Bare Plan",
      priceCents: 1000,
      durationDays: 30,
    });
    expect(plan.classCredits).toBe(0);
    expect(plan.description).toBeNull();
  });

  it("accepts a free plan", async () => {
    const plan = await callerFor(db, fx.users.admin).plans.create({
      name: "Free Trial",
      priceCents: 0,
      durationDays: 7,
    });
    expect(plan.priceCents).toBe(0);
  });

  it("does not special-case 999, so any value above it also reads as unlimited", async () => {
    const plan = await callerFor(db, fx.users.admin).plans.create({
      name: "Thousand",
      priceCents: 1000,
      durationDays: 30,
      classCredits: 1000,
    });
    expect(plan.classCredits).toBe(1000);

    await callerFor(db, fx.users.mNone).plans.subscribe({ planId: plan.id });
    await callerFor(db, fx.users.mNone).bookings.book({ classId: fx.classes.cFuture.id });

    const ms = await db.select().from(memberships).where(eq(memberships.userId, fx.users.mNone.id)).get();
    expect(ms!.creditsRemaining).toBe(1000); // never decremented, like 999
  });

  it("rejects a zero duration", async () => {
    await expect(
      callerFor(db, fx.users.admin).plans.create({
        name: "Zero",
        priceCents: 100,
        durationDays: 0,
      }),
    ).rejects.toThrow();
  });

  it("rejects a negative price", async () => {
    await expect(
      callerFor(db, fx.users.admin).plans.create({
        name: "Negative",
        priceCents: -1,
        durationDays: 30,
      }),
    ).rejects.toThrow();
  });

  it("rejects non-admins", async () => {
    await expect(
      callerFor(db, fx.users.trainer).plans.create({
        name: "Nope",
        priceCents: 100,
        durationDays: 30,
      }),
    ).rejects.toThrow("Admins only.");
  });
});

describe("plans.setActive", () => {
  it("retires a plan without touching memberships already sold", async () => {
    await callerFor(db, fx.users.admin).plans.setActive({
      id: fx.plans.creditPlan.id,
      active: false,
    });

    const plans = await anonCaller(db).plans.list();
    expect(plans.map((p) => p.name)).not.toContain("Credit Pack");

    // The existing member keeps their membership and can still book.
    const booking = await callerFor(db, fx.users.mCredits).bookings.book({
      classId: fx.classes.cFuture.id,
    });
    expect(booking.status).toBe("booked");
  });

  it("can bring a retired plan back", async () => {
    await callerFor(db, fx.users.admin).plans.setActive({
      id: fx.plans.retiredPlan.id,
      active: true,
    });
    const row = await db
      .select()
      .from(membershipPlans)
      .where(eq(membershipPlans.id, fx.plans.retiredPlan.id))
      .get();
    expect(row!.active).toBe(true);
  });

  it("returns undefined for an unknown plan rather than throwing", async () => {
    const result = await callerFor(db, fx.users.admin).plans.setActive({ id: 99999, active: false });
    expect(result).toBeUndefined();
  });
});
