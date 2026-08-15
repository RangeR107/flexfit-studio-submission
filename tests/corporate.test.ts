import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { companies, companyMembers, corporateBookings, checkins, classes } from "@/db/schema";

let db: TestDb;
let fx: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(FROZEN_NOW);
  db = createTestDb();
  fx = await seedFixture(db);
});

afterEach(() => vi.useRealTimers());

async function poolOf(companyId: number) {
  const c = await db.select().from(companies).where(eq(companies.id, companyId)).get();
  return c!.creditPoolBalance;
}

// ---------------------------------------------------------------------------
// corporateBookings.book
// ---------------------------------------------------------------------------

describe("corporateBookings.book", () => {
  it("books against the company pool and deducts from it", async () => {
    const booking = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    expect(booking).toMatchObject({
      status: "booked",
      creditsUsed: 1,
      companyId: fx.companies.company.id,
    });
    expect(await poolOf(fx.companies.company.id)).toBe(9); // 10 - 1
  });

  it("has no unlimited concept — the pool always decrements", async () => {
    await db
      .update(companies)
      .set({ creditPoolBalance: 999 })
      .where(eq(companies.id, fx.companies.company.id));

    await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    // A personal membership at 999 would be untouched. A pool at 999 is not.
    expect(await poolOf(fx.companies.company.id)).toBe(998);
  });

  it("rejects a member not linked to any company", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).corporateBookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("You are not linked to an active company.");
  });

  it("rejects a member whose company is deactivated", async () => {
    await db
      .update(companies)
      .set({ active: false })
      .where(eq(companies.id, fx.companies.company.id));

    await expect(
      callerFor(db, fx.users.mCorp).corporateBookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("You are not linked to an active company.");
  });

  it("rejects when the pool cannot cover the class", async () => {
    await db
      .update(companies)
      .set({ creditPoolBalance: 2 })
      .where(eq(companies.id, fx.companies.company.id));

    await expect(
      callerFor(db, fx.users.mCorp).corporateBookings.book({ classId: fx.classes.cCostly.id }),
    ).rejects.toThrow("Your company does not have enough credits.");
  });

  it("applies the same class gates as personal booking", async () => {
    const caller = callerFor(db, fx.users.mCorp);

    await expect(caller.corporateBookings.book({ classId: 99999 })).rejects.toThrow(
      "Class not found.",
    );
    await expect(
      caller.corporateBookings.book({ classId: fx.classes.cCancelled.id }),
    ).rejects.toThrow("This class has been cancelled.");
    await expect(caller.corporateBookings.book({ classId: fx.classes.cPast.id })).rejects.toThrow(
      "This class has already started.",
    );
  });

  it("rejects a duplicate", async () => {
    const caller = callerFor(db, fx.users.mCorp);
    await caller.corporateBookings.book({ classId: fx.classes.cFuture.id });

    await expect(
      caller.corporateBookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("You are already on the list for this class.");
  });

  it("waitlists free of charge when the corporate table is at capacity", async () => {
    await db.update(classes).set({ capacity: 1 }).where(eq(classes.id, fx.classes.cFuture.id));
    await db.insert(corporateBookings).values({
      classId: fx.classes.cFuture.id,
      userId: fx.users.mCredits.id,
      companyId: fx.companies.company.id,
      status: "booked",
      creditsUsed: 1,
      bookedAt: "2026-08-10 08:00:00",
    });

    const booking = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    expect(booking.status).toBe("waitlisted");
    expect(booking.creditsUsed).toBe(0);
    expect(await poolOf(fx.companies.company.id)).toBe(10); // untouched
  });

  it("BUG-19: capacity is counted per table, so both systems can fill the same class", async () => {
    // cFuture has capacity 2. Fill it with personal bookings.
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    await callerFor(db, fx.users.mUnlimited).bookings.book({ classId: fx.classes.cFuture.id });

    const rows = await anonCaller(db).classes.list();
    expect(rows.find((r) => r.id === fx.classes.cFuture.id)!.full).toBe(true);

    // The corporate side counts only corporate_bookings, so it sees an empty class.
    const corp = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });
    expect(corp.status).toBe("booked"); // third confirmed seat in a class of 2
  });

  it("BUG-19: corporate bookings are invisible to the public schedule", async () => {
    await callerFor(db, fx.users.mCorp).corporateBookings.book({ classId: fx.classes.cFuture.id });

    const rows = await anonCaller(db).classes.list();
    expect(rows.find((r) => r.id === fx.classes.cFuture.id)!.booked).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// corporateBookings.cancel
// ---------------------------------------------------------------------------

describe("corporateBookings.cancel", () => {
  it("refunds the pool outside the 24 hour window", async () => {
    const caller = callerFor(db, fx.users.mCorp);
    const booking = await caller.corporateBookings.book({ classId: fx.classes.cFuture.id }); // +48h
    expect(await poolOf(fx.companies.company.id)).toBe(9);

    const result = await caller.corporateBookings.cancel({ bookingId: booking.id });

    expect(result).toEqual({ ok: true, refunded: true });
    expect(await poolOf(fx.companies.company.id)).toBe(10);
  });

  it("uses 24 hours, not the personal 12", async () => {
    // A class at +18h is refundable personally but NOT corporately.
    const [cls] = await db
      .insert(classes)
      .values({
        name: "Eighteen Hours",
        room: "Studio A",
        capacity: 5,
        startsAt: new Date(FROZEN_NOW.getTime() + 18 * 3_600_000).toISOString(),
        creditCost: 1,
      })
      .returning();

    const caller = callerFor(db, fx.users.mCorp);
    const booking = await caller.corporateBookings.book({ classId: cls.id });
    const result = await caller.corporateBookings.cancel({ bookingId: booking.id });

    expect(result.refunded).toBe(false);
    expect(await poolOf(fx.companies.company.id)).toBe(9); // forfeited
  });

  it("rejects cancelling somebody else's booking as a member", async () => {
    const booking = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    await expect(
      callerFor(db, fx.users.mCredits).corporateBookings.cancel({ bookingId: booking.id }),
    ).rejects.toThrow("You cannot cancel this booking.");
  });

  it("allows staff to cancel", async () => {
    const booking = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    const result = await callerFor(db, fx.users.admin).corporateBookings.cancel({
      bookingId: booking.id,
    });
    expect(result.ok).toBe(true);
  });

  it("rejects an already-cancelled booking", async () => {
    const caller = callerFor(db, fx.users.mCorp);
    const booking = await caller.corporateBookings.book({ classId: fx.classes.cFuture.id });
    await caller.corporateBookings.cancel({ bookingId: booking.id });

    await expect(caller.corporateBookings.cancel({ bookingId: booking.id })).rejects.toThrow(
      "This booking is no longer active.",
    );
  });

  it("promotes the next waitlisted corporate member", async () => {
    await db.update(classes).set({ capacity: 1 }).where(eq(classes.id, fx.classes.cFuture.id));
    const [seat] = await db
      .insert(corporateBookings)
      .values({
        classId: fx.classes.cFuture.id,
        userId: fx.users.mCredits.id,
        companyId: fx.companies.company.id,
        status: "booked",
        creditsUsed: 1,
        bookedAt: "2026-08-10 08:00:00",
      })
      .returning();

    const wl = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });
    expect(wl.status).toBe("waitlisted");

    await callerFor(db, fx.users.admin).corporateBookings.cancel({ bookingId: seat.id });

    const promoted = await db
      .select()
      .from(corporateBookings)
      .where(eq(corporateBookings.id, wl.id))
      .get();
    expect(promoted!.status).toBe("booked");
    expect(promoted!.creditsUsed).toBe(1);
  });

  it("KEY DIVERGENCE: promotion refuses to overdraw the pool, unlike the personal path", async () => {
    // Personal promotion deducts and clamps to zero (BUG-07). The corporate
    // version checks affordability first and, if short, promotes for FREE.
    await db.update(classes).set({ capacity: 1 }).where(eq(classes.id, fx.classes.cCostly.id));
    const [seat] = await db
      .insert(corporateBookings)
      .values({
        classId: fx.classes.cCostly.id,
        userId: fx.users.mCredits.id,
        companyId: fx.companies.company.id,
        status: "booked",
        creditsUsed: 5,
        bookedAt: "2026-08-10 08:00:00",
      })
      .returning();

    const wl = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cCostly.id,
    });
    expect(wl.status).toBe("waitlisted");

    // Drop the pool below the class cost, then free the seat.
    await db
      .update(companies)
      .set({ creditPoolBalance: 2 })
      .where(eq(companies.id, fx.companies.company.id));

    await callerFor(db, fx.users.admin).corporateBookings.cancel({ bookingId: seat.id });

    const promoted = await db
      .select()
      .from(corporateBookings)
      .where(eq(corporateBookings.id, wl.id))
      .get();

    expect(promoted!.status).toBe("booked");
    expect(promoted!.creditsUsed).toBe(5);
    // The seat was granted but the pool was NOT charged — 2, not 0.
    expect(await poolOf(fx.companies.company.id)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// corporateBookings.mine / markAttended / rosterFor
// ---------------------------------------------------------------------------

describe("corporateBookings.mine", () => {
  it("returns upcoming corporate bookings with the company name", async () => {
    await callerFor(db, fx.users.mCorp).corporateBookings.book({ classId: fx.classes.cFuture.id });

    const rows = await callerFor(db, fx.users.mCorp).corporateBookings.mine();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ className: "Sunrise Yoga", companyName: "TestCorp" });
  });

  it("excludes past classes by default", async () => {
    await db.insert(corporateBookings).values({
      classId: fx.classes.cPast.id,
      userId: fx.users.mCorp.id,
      companyId: fx.companies.company.id,
      status: "attended",
      creditsUsed: 1,
    });

    expect(await callerFor(db, fx.users.mCorp).corporateBookings.mine()).toHaveLength(0);
    expect(
      await callerFor(db, fx.users.mCorp).corporateBookings.mine({ includePast: true }),
    ).toHaveLength(1);
  });
});

describe("corporateBookings.markAttended", () => {
  it("marks attended", async () => {
    const booking = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    const result = await callerFor(db, fx.users.admin).corporateBookings.markAttended({
      bookingId: booking.id,
    });
    expect(result).toEqual({ ok: true });
  });

  it("BUG-20: writes a check-in with a null bookingId and a defaulted source", async () => {
    const booking = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    await callerFor(db, fx.users.admin).corporateBookings.markAttended({
      bookingId: booking.id,
      source: "kiosk", // ignored
    });

    const ci = await db.select().from(checkins).get();
    expect(ci!.bookingId).toBeNull();
    expect(ci!.source).toBe("front_desk"); // the requested 'kiosk' is dropped

    // And it can never be counted for the class.
    const count = await callerFor(db, fx.users.trainer).bookings.checkinCountFor({
      classId: fx.classes.cFuture.id,
    });
    expect(count).toEqual({ count: 0 });
  });

  it("rejects a waitlisted booking", async () => {
    await db.update(classes).set({ capacity: 1 }).where(eq(classes.id, fx.classes.cFuture.id));
    await db.insert(corporateBookings).values({
      classId: fx.classes.cFuture.id,
      userId: fx.users.mCredits.id,
      companyId: fx.companies.company.id,
      status: "booked",
      creditsUsed: 1,
    });
    const wl = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    await expect(
      callerFor(db, fx.users.admin).corporateBookings.markAttended({ bookingId: wl.id }),
    ).rejects.toThrow("Only confirmed bookings can be checked in.");
  });

  it("rejects a member", async () => {
    await expect(
      callerFor(db, fx.users.mCorp).corporateBookings.markAttended({ bookingId: 1 }),
    ).rejects.toThrow("Staff only.");
  });
});

describe("corporateBookings.rosterFor", () => {
  it("returns corporate attendees with their company", async () => {
    await callerFor(db, fx.users.mCorp).corporateBookings.book({ classId: fx.classes.cFuture.id });

    const roster = await callerFor(db, fx.users.trainer).corporateBookings.rosterFor({
      classId: fx.classes.cFuture.id,
    });
    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({ memberName: "Carl Corp", companyName: "TestCorp" });
  });

  it("is a separate list from the personal roster", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    await callerFor(db, fx.users.mCorp).corporateBookings.book({ classId: fx.classes.cFuture.id });

    const personal = await callerFor(db, fx.users.trainer).bookings.rosterFor({
      classId: fx.classes.cFuture.id,
    });
    const corporate = await callerFor(db, fx.users.trainer).corporateBookings.rosterFor({
      classId: fx.classes.cFuture.id,
    });

    // Staff must call both to see everyone in the room.
    expect(personal).toHaveLength(1);
    expect(corporate).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// adminCompanies
// ---------------------------------------------------------------------------

describe("adminCompanies", () => {
  it("lists companies newest first", async () => {
    const rows = await callerFor(db, fx.users.admin).adminCompanies.list();
    expect(rows.map((r) => r.name)).toContain("TestCorp");
    expect(rows).toHaveLength(2);
  });

  it("returns detail with members and recent bookings", async () => {
    const result = await callerFor(db, fx.users.admin).adminCompanies.getById({
      id: fx.companies.company.id,
    });

    expect(result).toMatchObject({ name: "TestCorp", creditPoolBalance: 10 });
    expect(result.members).toHaveLength(1);
    expect(result.members[0]).toMatchObject({ name: "Carl Corp", email: "corp@test.com" });
    expect(result.recentBookings).toEqual([]);
  });

  it("rejects an unknown company", async () => {
    await expect(
      callerFor(db, fx.users.admin).adminCompanies.getById({ id: 99999 }),
    ).rejects.toThrow("Company not found.");
  });

  it("creates a company as active", async () => {
    const created = await callerFor(db, fx.users.admin).adminCompanies.create({
      name: "NewCo",
      contactEmail: "hr@newco.test",
      creditPoolBalance: 25,
    });
    expect(created).toMatchObject({ name: "NewCo", active: true, creditPoolBalance: 25 });
  });

  it("defaults the opening balance to zero and allows a negative one", async () => {
    const zero = await callerFor(db, fx.users.admin).adminCompanies.create({
      name: "ZeroCo",
      contactEmail: "hr@zero.test",
    });
    expect(zero.creditPoolBalance).toBe(0);

    const negative = await callerFor(db, fx.users.admin).adminCompanies.create({
      name: "NegativeCo",
      contactEmail: "hr@neg.test",
      creditPoolBalance: -50,
    });
    expect(negative.creditPoolBalance).toBe(-50); // no nonnegative constraint
  });

  it("rejects a malformed contact email", async () => {
    await expect(
      callerFor(db, fx.users.admin).adminCompanies.create({
        name: "BadCo",
        contactEmail: "not-an-email",
      }),
    ).rejects.toThrow();
  });

  it("BUG-22: topUp creates no payment record", async () => {
    await callerFor(db, fx.users.admin).adminCompanies.topUp({
      id: fx.companies.company.id,
      amount: 100,
    });

    expect(await poolOf(fx.companies.company.id)).toBe(110);

    // Nothing lands in payments, so corporate income never reaches revenue reports.
    const revenue = await callerFor(db, fx.users.admin).admin.revenueByMonth();
    expect(revenue).toEqual([]);
  });

  it("rejects a non-positive top up", async () => {
    await expect(
      callerFor(db, fx.users.admin).adminCompanies.topUp({ id: fx.companies.company.id, amount: 0 }),
    ).rejects.toThrow();
  });

  it("deactivating leaves the balance and existing bookings alone", async () => {
    const booking = await callerFor(db, fx.users.mCorp).corporateBookings.book({
      classId: fx.classes.cFuture.id,
    });

    await callerFor(db, fx.users.admin).adminCompanies.updateActive({
      id: fx.companies.company.id,
      active: false,
    });

    const row = await db
      .select()
      .from(corporateBookings)
      .where(eq(corporateBookings.id, booking.id))
      .get();
    expect(row!.status).toBe("booked");
    expect(await poolOf(fx.companies.company.id)).toBe(9);
  });

  it("links a member and rejects duplicates", async () => {
    const link = await callerFor(db, fx.users.admin).adminCompanies.linkMember({
      companyId: fx.companies.inactiveCompany.id,
      userId: fx.users.mCredits.id,
    });
    expect(link.userId).toBe(fx.users.mCredits.id);

    await expect(
      callerFor(db, fx.users.admin).adminCompanies.linkMember({
        companyId: fx.companies.inactiveCompany.id,
        userId: fx.users.mCredits.id,
      }),
    ).rejects.toThrow("This member is already linked to this company.");
  });

  it("allows one member to belong to several companies", async () => {
    await callerFor(db, fx.users.admin).adminCompanies.linkMember({
      companyId: fx.companies.inactiveCompany.id,
      userId: fx.users.mCorp.id,
    });

    const rows = await db
      .select()
      .from(companyMembers)
      .where(eq(companyMembers.userId, fx.users.mCorp.id));
    expect(rows).toHaveLength(2);
  });

  it("refuses to link staff", async () => {
    await expect(
      callerFor(db, fx.users.admin).adminCompanies.linkMember({
        companyId: fx.companies.company.id,
        userId: fx.users.trainer.id,
      }),
    ).rejects.toThrow("Only members can be linked to companies.");
  });

  it("reports missing company and user separately", async () => {
    await expect(
      callerFor(db, fx.users.admin).adminCompanies.linkMember({
        companyId: 99999,
        userId: fx.users.mCredits.id,
      }),
    ).rejects.toThrow("Company not found.");

    await expect(
      callerFor(db, fx.users.admin).adminCompanies.linkMember({
        companyId: fx.companies.company.id,
        userId: 99999,
      }),
    ).rejects.toThrow("User not found.");
  });

  it("unlinks a member without touching past bookings", async () => {
    await callerFor(db, fx.users.mCorp).corporateBookings.book({ classId: fx.classes.cFuture.id });
    const link = await db
      .select()
      .from(companyMembers)
      .where(eq(companyMembers.userId, fx.users.mCorp.id))
      .get();

    const result = await callerFor(db, fx.users.admin).adminCompanies.unlinkMember({
      companyMemberId: link!.id,
    });
    expect(result).toEqual({ ok: true });

    const bookingsLeft = await db.select().from(corporateBookings);
    expect(bookingsLeft).toHaveLength(1); // still there
  });

  it("rejects unlinking an unknown link", async () => {
    await expect(
      callerFor(db, fx.users.admin).adminCompanies.unlinkMember({ companyMemberId: 99999 }),
    ).rejects.toThrow("Company member link not found.");
  });

  it("rejects trainers across the board", async () => {
    await expect(
      callerFor(db, fx.users.trainer).adminCompanies.list(),
    ).rejects.toThrow("Admins only.");
  });
});
