import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { memberships } from "@/db/schema";
import { eq } from "drizzle-orm";

let db: TestDb;
let fx: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(FROZEN_NOW);
  db = createTestDb();
  fx = await seedFixture(db);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("harness", () => {
  it("freezes the clock", () => {
    expect(new Date().toISOString()).toBe("2026-08-12T09:00:00.000Z");
  });

  it("seeds an isolated database", async () => {
    const plans = await anonCaller(db).plans.list();
    // The retired plan is filtered out; the two active ones remain.
    expect(plans.map((p) => p.name)).toEqual(["Credit Pack", "Unlimited Monthly"]);
  });

  it("enforces auth on protected procedures", async () => {
    await expect(anonCaller(db).members.profile()).rejects.toThrow(TRPCError);
    await expect(anonCaller(db).members.profile()).rejects.toThrow("Sign in required.");
  });

  it("enforces role on admin procedures", async () => {
    await expect(callerFor(db, fx.users.mCredits).admin.stats()).rejects.toThrow("Admins only.");
    await expect(callerFor(db, fx.users.trainer).admin.stats()).rejects.toThrow("Admins only.");
    await expect(callerFor(db, fx.users.admin).admin.stats()).resolves.toBeDefined();
  });
});

describe("harness proves real business rules run", () => {
  it("books a class and deducts credits", async () => {
    const caller = callerFor(db, fx.users.mCredits);

    const booking = await caller.bookings.book({ classId: fx.classes.cFuture.id });
    expect(booking.status).toBe("booked");
    expect(booking.creditsUsed).toBe(1);

    const ms = await db
      .select()
      .from(memberships)
      .where(eq(memberships.id, fx.memberships.msCredits.id))
      .get();
    expect(ms!.creditsRemaining).toBe(9); // was 10
  });

  it("waitlists when the class is full, and charges nothing", async () => {
    const caller = callerFor(db, fx.users.mCredits);

    const booking = await caller.bookings.book({ classId: fx.classes.cFull.id });
    expect(booking.status).toBe("waitlisted");
    expect(booking.creditsUsed).toBe(0);

    const ms = await db
      .select()
      .from(memberships)
      .where(eq(memberships.id, fx.memberships.msCredits.id))
      .get();
    expect(ms!.creditsRemaining).toBe(10); // untouched
  });

  it("never decrements an unlimited membership", async () => {
    const caller = callerFor(db, fx.users.mUnlimited);
    await caller.bookings.book({ classId: fx.classes.cFuture.id });

    const ms = await db
      .select()
      .from(memberships)
      .where(eq(memberships.id, fx.memberships.msUnlimited.id))
      .get();
    expect(ms!.creditsRemaining).toBe(999);
  });

  it("rejects booking without a membership", async () => {
    await expect(
      callerFor(db, fx.users.mNone).bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("An active membership is required to book classes.");
  });

  it("rejects a class that has already started", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cPast.id }),
    ).rejects.toThrow("This class has already started.");
  });
});
