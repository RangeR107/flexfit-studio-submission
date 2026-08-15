import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { memberships, users } from "@/db/schema";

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
// members.profile
// ---------------------------------------------------------------------------

describe("members.profile", () => {
  it("returns identity, membership and attendance count", async () => {
    const profile = await callerFor(db, fx.users.mCredits).members.profile();

    expect(profile).toMatchObject({
      id: fx.users.mCredits.id,
      name: "Cora Credits",
      email: "credits@test.com",
      role: "member",
      classesAttended: 1, // bPastAttended
    });
    expect(profile.membership).toMatchObject({
      planName: "Credit Pack",
      status: "active",
      creditsRemaining: 10,
      planCredits: 10,
    });
  });

  it("returns null membership when the member has none", async () => {
    const profile = await callerFor(db, fx.users.mNone).members.profile();
    expect(profile.membership).toBeNull();
    expect(profile.classesAttended).toBe(0);
  });

  it("BUG-25: shows an expired membership, unlike the booking engine", async () => {
    const profile = await callerFor(db, fx.users.mExpired).members.profile();

    // profile applies no status or expiry filter...
    expect(profile.membership).toMatchObject({ status: "expired", creditsRemaining: 4 });

    // ...while booking refuses the very same member.
    await expect(
      callerFor(db, fx.users.mExpired).bookings.book({ classId: fx.classes.cFuture.id }),
    ).rejects.toThrow("An active membership is required to book classes.");
  });

  it("BUG-25: shows a cancelled membership with its credits", async () => {
    await db
      .update(memberships)
      .set({ status: "cancelled" })
      .where(eq(memberships.id, fx.memberships.msCredits.id));

    const profile = await callerFor(db, fx.users.mCredits).members.profile();
    expect(profile.membership).toMatchObject({ status: "cancelled", creditsRemaining: 10 });
  });

  it("BUG-03: picks the membership with the furthest expiry, not the newest purchase", async () => {
    // A long-dated plan bought first...
    await db.insert(memberships).values({
      userId: fx.users.mCredits.id,
      planId: fx.plans.unlimitedPlan.id,
      startDate: "2026-01-01",
      endDate: "2027-12-31",
      creditsRemaining: 999,
      status: "active",
    });
    // ...then a shorter one bought today.
    await db.insert(memberships).values({
      userId: fx.users.mCredits.id,
      planId: fx.plans.creditPlan.id,
      startDate: "2026-08-12",
      endDate: "2026-09-12",
      creditsRemaining: 10,
      status: "active",
    });

    const profile = await callerFor(db, fx.users.mCredits).members.profile();
    // The newest purchase is invisible; the 2027 plan wins forever.
    expect(profile.membership).toMatchObject({ endDate: "2027-12-31", planName: "Unlimited Monthly" });
  });

  it("counts only attended bookings", async () => {
    await callerFor(db, fx.users.mCredits).bookings.book({ classId: fx.classes.cFuture.id });
    const profile = await callerFor(db, fx.users.mCredits).members.profile();
    expect(profile.classesAttended).toBe(1); // the new 'booked' row does not count
  });

  it("requires sign-in", async () => {
    await expect(anonCaller(db).members.profile()).rejects.toThrow("Sign in required.");
  });
});

// ---------------------------------------------------------------------------
// members.updateProfile
// ---------------------------------------------------------------------------

describe("members.updateProfile", () => {
  it("updates name and phone", async () => {
    const updated = await callerFor(db, fx.users.mCredits).members.updateProfile({
      name: "Cora Renamed",
      phone: "+91 99999 99999",
    });
    expect(updated).toMatchObject({ name: "Cora Renamed", phone: "+91 99999 99999" });
  });

  it("updates only the field supplied", async () => {
    const updated = await callerFor(db, fx.users.mCredits).members.updateProfile({
      name: "Only Name",
    });
    expect(updated.name).toBe("Only Name");
    expect(updated.phone).toBe("+91 90000 00004"); // unchanged
  });

  it("accepts null to clear the phone", async () => {
    const updated = await callerFor(db, fx.users.mCredits).members.updateProfile({ phone: null });
    expect(updated.phone).toBeNull();
  });

  it("rejects an empty name", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).members.updateProfile({ name: "" }),
    ).rejects.toThrow();
  });

  it("fails when called with no fields at all", async () => {
    // The validated object is passed straight to .set(), producing an empty
    // SET clause that Drizzle rejects.
    await expect(
      callerFor(db, fx.users.mCredits).members.updateProfile({}),
    ).rejects.toThrow();
  });

  it("cannot change another user", async () => {
    await callerFor(db, fx.users.mCredits).members.updateProfile({ name: "Mine" });
    const other = await db.select().from(users).where(eq(users.id, fx.users.mUnlimited.id)).get();
    expect(other!.name).toBe("Uma Unlimited");
  });
});

// ---------------------------------------------------------------------------
// members.search
// ---------------------------------------------------------------------------

describe("members.search", () => {
  it("matches on name", async () => {
    const rows = await callerFor(db, fx.users.admin).members.search({ q: "Cora" });
    expect(rows.map((r) => r.email)).toEqual(["credits@test.com"]);
  });

  it("matches on email", async () => {
    const rows = await callerFor(db, fx.users.admin).members.search({ q: "unlimited@" });
    expect(rows.map((r) => r.name)).toEqual(["Uma Unlimited"]);
  });

  it("returns every user, staff included, when the query is empty", async () => {
    const rows = await callerFor(db, fx.users.admin).members.search({ q: "" });
    expect(rows).toHaveLength(9); // all fixture users
    expect(rows.map((r) => r.role)).toContain("admin");
    expect(rows.map((r) => r.role)).toContain("trainer");
  });

  it("treats a whitespace-only query as empty", async () => {
    const rows = await callerFor(db, fx.users.admin).members.search({ q: "   " });
    expect(rows).toHaveLength(9);
  });

  it("honours the limit", async () => {
    const rows = await callerFor(db, fx.users.admin).members.search({ q: "", limit: 3 });
    expect(rows).toHaveLength(3);
  });

  it("never returns passwordHash", async () => {
    const rows = await callerFor(db, fx.users.admin).members.search({ q: "Cora" });
    expect(rows[0]).not.toHaveProperty("passwordHash");
  });

  it("is available to trainers but not members", async () => {
    await expect(
      callerFor(db, fx.users.trainer).members.search({ q: "Cora" }),
    ).resolves.toHaveLength(1);

    await expect(
      callerFor(db, fx.users.mCredits).members.search({ q: "Cora" }),
    ).rejects.toThrow("Staff only.");
  });
});

// ---------------------------------------------------------------------------
// members.byId
// ---------------------------------------------------------------------------

describe("members.byId", () => {
  it("returns the user with membership history and no password hash", async () => {
    const result = await callerFor(db, fx.users.admin).members.byId({ id: fx.users.mCredits.id });

    expect(result).toMatchObject({ name: "Cora Credits", email: "credits@test.com" });
    expect(result).not.toHaveProperty("passwordHash");
    expect(result.memberships).toHaveLength(1);
    expect(result.memberships[0]).toMatchObject({ planName: "Credit Pack", status: "active" });
  });

  it("orders memberships by startDate descending", async () => {
    await db.insert(memberships).values({
      userId: fx.users.mCredits.id,
      planId: fx.plans.unlimitedPlan.id,
      startDate: "2026-08-12",
      endDate: "2026-09-11",
      creditsRemaining: 999,
      status: "active",
    });

    const result = await callerFor(db, fx.users.admin).members.byId({ id: fx.users.mCredits.id });
    expect(result.memberships.map((m) => m.startDate)).toEqual(["2026-08-12", "2026-08-02"]);
  });

  it("returns an empty history for a member with no memberships", async () => {
    const result = await callerFor(db, fx.users.admin).members.byId({ id: fx.users.mNone.id });
    expect(result.memberships).toEqual([]);
  });

  it("rejects an unknown id", async () => {
    await expect(
      callerFor(db, fx.users.admin).members.byId({ id: 99999 }),
    ).rejects.toThrow("Member not found.");
  });

  it("works for any user, not only members", async () => {
    const result = await callerFor(db, fx.users.admin).members.byId({ id: fx.users.trainer.id });
    expect(result.role).toBe("trainer");
  });

  it("rejects a member", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).members.byId({ id: fx.users.mCredits.id }),
    ).rejects.toThrow("Staff only.");
  });
});

// ---------------------------------------------------------------------------
// members.setActive / setRole
// ---------------------------------------------------------------------------

describe("members.setActive", () => {
  it("deactivates a user", async () => {
    const updated = await callerFor(db, fx.users.admin).members.setActive({
      id: fx.users.mCredits.id,
      active: false,
    });
    expect(updated.active).toBe(false);
  });

  it("returns undefined for an unknown id rather than throwing", async () => {
    const result = await callerFor(db, fx.users.admin).members.setActive({
      id: 99999,
      active: false,
    });
    expect(result).toBeUndefined();
  });

  it("rejects a trainer", async () => {
    await expect(
      callerFor(db, fx.users.trainer).members.setActive({ id: fx.users.mCredits.id, active: false }),
    ).rejects.toThrow("Admins only.");
  });
});

describe("members.setRole", () => {
  it("promotes a member to trainer", async () => {
    const updated = await callerFor(db, fx.users.admin).members.setRole({
      id: fx.users.mCredits.id,
      role: "trainer",
    });
    expect(updated.role).toBe("trainer");
  });

  it("allows an admin to demote themselves, with no last-admin guard", async () => {
    const updated = await callerFor(db, fx.users.admin).members.setRole({
      id: fx.users.admin.id,
      role: "member",
    });
    expect(updated.role).toBe("member"); // the only admin is now gone
  });

  it("rejects an unknown role", async () => {
    await expect(
      // @ts-expect-error — deliberately outside the enum
      callerFor(db, fx.users.admin).members.setRole({ id: fx.users.mCredits.id, role: "owner" }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// members.lookupByEmailOrPhone
// ---------------------------------------------------------------------------

describe("members.lookupByEmailOrPhone", () => {
  it("finds a member by full email", async () => {
    const user = await callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({
      query: "credits@test.com",
    });
    expect(user.id).toBe(fx.users.mCredits.id);
  });

  it("finds a member by phone", async () => {
    const user = await callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({
      query: "+91 90000 00004",
    });
    expect(user.id).toBe(fx.users.mCredits.id);
  });

  it("BUG-28: a broad substring fails entirely when the first row is staff", async () => {
    // "90000 0000" matches all nine users' phones. `.get()` takes the first by
    // rowid — the admin — which is not a member, so the lookup throws even
    // though six genuine members also matched.
    await expect(
      callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({ query: "90000 0000" }),
    ).rejects.toThrow("Member not found.");
  });

  it("BUG-28: the same applies to a broad email substring", async () => {
    await expect(
      callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({ query: "@test.com" }),
    ).rejects.toThrow("Member not found.");
  });

  it("BUG-28: a substring unique to one member does resolve", async () => {
    const user = await callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({
      query: "00004",
    });
    expect(user.id).toBe(fx.users.mCredits.id);
  });

  it("rejects when the first match is not a member", async () => {
    // trainer@test.com matches, is not a member, so the lookup fails outright.
    await expect(
      callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({ query: "trainer@test.com" }),
    ).rejects.toThrow("Member not found.");
  });

  it("rejects when nothing matches", async () => {
    await expect(
      callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({ query: "zzzznothing" }),
    ).rejects.toThrow("Member not found.");
  });

  it("finds deactivated members", async () => {
    const user = await callerFor(db, fx.users.admin).members.lookupByEmailOrPhone({
      query: "inactive@test.com",
    });
    expect(user.active).toBe(false); // still checked in-able at the kiosk
  });

  it("rejects a member caller", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).members.lookupByEmailOrPhone({ query: "credits@test.com" }),
    ).rejects.toThrow("Staff only.");
  });
});
