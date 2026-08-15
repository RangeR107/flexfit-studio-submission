import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, hoursFromNow, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { classes, notifications, trainerAvailability, users } from "@/db/schema";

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
// notifications
// ---------------------------------------------------------------------------

describe("notifications.unreadCount", () => {
  it("returns a bare number, not an object", async () => {
    const count = await callerFor(db, fx.users.mCredits).notifications.unreadCount();
    expect(count).toBe(2); // two unread in the fixture
    expect(typeof count).toBe("number");
  });

  it("returns 0 when everything is read", async () => {
    await callerFor(db, fx.users.mCredits).notifications.markAllAsRead();
    const count = await callerFor(db, fx.users.mCredits).notifications.unreadCount();
    expect(count).toBe(0);
    // BUG-36: the navbar renders this 0 literally beside the bell.
  });

  it("counts only the caller's notifications", async () => {
    expect(await callerFor(db, fx.users.mUnlimited).notifications.unreadCount()).toBe(1);
    expect(await callerFor(db, fx.users.mNone).notifications.unreadCount()).toBe(0);
  });

  it("requires sign-in", async () => {
    await expect(anonCaller(db).notifications.unreadCount()).rejects.toThrow("Sign in required.");
  });
});

describe("notifications.list", () => {
  it("returns the caller's notifications newest first", async () => {
    const rows = await callerFor(db, fx.users.mCredits).notifications.list();
    expect(rows.map((r) => r.title)).toEqual(["Already read", "Unread two", "Unread one"]);
  });

  it("includes read and unread alike", async () => {
    const rows = await callerFor(db, fx.users.mCredits).notifications.list();
    expect(rows.filter((r) => r.read)).toHaveLength(1);
    expect(rows.filter((r) => !r.read)).toHaveLength(2);
  });

  it("honours the limit", async () => {
    const rows = await callerFor(db, fx.users.mCredits).notifications.list({ limit: 1 });
    expect(rows).toHaveLength(1);
  });

  it("does not leak other members' notifications", async () => {
    const rows = await callerFor(db, fx.users.mUnlimited).notifications.list();
    expect(rows.map((r) => r.title)).toEqual(["For Uma"]);
  });
});

describe("notifications.markAllAsRead", () => {
  it("marks every unread notification read", async () => {
    const result = await callerFor(db, fx.users.mCredits).notifications.markAllAsRead();
    expect(result).toEqual({ ok: true });

    const rows = await callerFor(db, fx.users.mCredits).notifications.list();
    expect(rows.every((r) => r.read)).toBe(true);
  });

  it("does not touch other members", async () => {
    await callerFor(db, fx.users.mCredits).notifications.markAllAsRead();
    expect(await callerFor(db, fx.users.mUnlimited).notifications.unreadCount()).toBe(1);
  });

  it("is a no-op when nothing is unread", async () => {
    const result = await callerFor(db, fx.users.mNone).notifications.markAllAsRead();
    expect(result).toEqual({ ok: true });
  });
});

describe("notifications.broadcast", () => {
  it("sends an announcement to every member and reports the count", async () => {
    const result = await callerFor(db, fx.users.admin).notifications.broadcast({
      title: "Studio closed",
      message: "Closed on Monday.",
    });

    expect(result).toEqual({ ok: true, count: 6 }); // six users with role='member'

    const rows = await db.select().from(notifications).where(eq(notifications.title, "Studio closed"));
    expect(rows).toHaveLength(6);
    expect(rows[0].type).toBe("announcement");
    expect(rows[0].read).toBe(false);
  });

  it("BUG-27: reaches deactivated members despite the variable being named activeMembers", async () => {
    await callerFor(db, fx.users.admin).notifications.broadcast({
      title: "To everyone",
      message: "Including the deactivated.",
    });

    const rows = await db.select().from(notifications).where(eq(notifications.title, "To everyone"));
    expect(rows.map((r) => r.userId)).toContain(fx.users.mInactive.id);
  });

  it("never reaches trainers or admins", async () => {
    await callerFor(db, fx.users.admin).notifications.broadcast({
      title: "Members only",
      message: "Staff never see this.",
    });

    const rows = await db.select().from(notifications).where(eq(notifications.title, "Members only"));
    const recipients = rows.map((r) => r.userId);
    expect(recipients).not.toContain(fx.users.admin.id);
    expect(recipients).not.toContain(fx.users.trainer.id);
  });

  it("accepts empty strings — the API has no length constraint", async () => {
    const result = await callerFor(db, fx.users.admin).notifications.broadcast({
      title: "",
      message: "",
    });
    expect(result.count).toBe(6); // the UI blocks this client-side; the API does not
  });

  it("returns count 0 and writes nothing when there are no members", async () => {
    await db.update(users).set({ role: "trainer" }).where(eq(users.role, "member"));

    const result = await callerFor(db, fx.users.admin).notifications.broadcast({
      title: "Nobody",
      message: "Nobody.",
    });
    expect(result).toEqual({ ok: true, count: 0 });
  });

  it("rejects non-admins", async () => {
    await expect(
      callerFor(db, fx.users.trainer).notifications.broadcast({ title: "x", message: "y" }),
    ).rejects.toThrow("Admins only.");
  });
});

// ---------------------------------------------------------------------------
// trainers
// ---------------------------------------------------------------------------

describe("trainers.upcomingClasses", () => {
  it("returns the trainer's future, non-cancelled classes", async () => {
    const rows = await callerFor(db, fx.users.trainer).trainers.upcomingClasses();
    const names = rows.map((r) => r.name);

    expect(names).toContain("Sunrise Yoga");
    expect(names).toContain("HIIT Circuit");
    expect(names).not.toContain("Power Vinyasa"); // past
    expect(names).not.toContain("Boxing Fundamentals"); // cancelled, and trainer2's
  });

  it("does not return another trainer's classes", async () => {
    const rows = await callerFor(db, fx.users.trainer2).trainers.upcomingClasses();
    expect(rows.map((r) => r.name)).not.toContain("HIIT Circuit");
  });

  it("rejects an admin — trainerProcedure is trainer-only, unlike staffProcedure", async () => {
    // An admin is staff, but this rejects them — the gate is trainer-only.
    // (Was a hand-written inline check before Module 5; now trainerProcedure.
    // Same rejection, same message, different mechanism.)
    await expect(
      callerFor(db, fx.users.admin).trainers.upcomingClasses(),
    ).rejects.toThrow("Only trainers can access this.");

    await expect(
      callerFor(db, fx.users.mCredits).trainers.upcomingClasses(),
    ).rejects.toThrow("Only trainers can access this.");
  });
});

describe("trainers.availability", () => {
  it("returns the trainer's rows ordered by day", async () => {
    const rows = await callerFor(db, fx.users.trainer).trainers.availability();
    expect(rows.map((r) => r.dayOfWeek)).toEqual([3, 4]);
  });

  it("is empty for a trainer with none set", async () => {
    expect(await callerFor(db, fx.users.trainer2).trainers.availability()).toEqual([]);
  });

  it("rejects an admin", async () => {
    await expect(
      callerFor(db, fx.users.admin).trainers.availability(),
    ).rejects.toThrow("Only trainers can access this.");
  });
});

describe("trainers.setAvailability", () => {
  it("inserts a new day", async () => {
    const row = await callerFor(db, fx.users.trainer2).trainers.setAvailability({
      dayOfWeek: 1,
      startTime: "09:00",
      endTime: "17:00",
    });
    expect(row).toMatchObject({ dayOfWeek: 1, startTime: "09:00", endTime: "17:00" });
  });

  it("updates an existing day rather than duplicating it", async () => {
    await callerFor(db, fx.users.trainer).trainers.setAvailability({
      dayOfWeek: 3,
      startTime: "07:00",
      endTime: "11:00",
    });

    const rows = await db
      .select()
      .from(trainerAvailability)
      .where(eq(trainerAvailability.trainerId, fx.users.trainer.id));
    expect(rows).toHaveLength(2); // still 2, not 3
    expect(rows.find((r) => r.dayOfWeek === 3)).toMatchObject({
      startTime: "07:00",
      endTime: "11:00",
    });
  });

  it("does not validate the time format", async () => {
    const row = await callerFor(db, fx.users.trainer2).trainers.setAvailability({
      dayOfWeek: 2,
      startTime: "not-a-time",
      endTime: "also-not",
    });
    expect(row.startTime).toBe("not-a-time");
  });

  it("does not check that end is after start", async () => {
    const row = await callerFor(db, fx.users.trainer2).trainers.setAvailability({
      dayOfWeek: 2,
      startTime: "20:00",
      endTime: "06:00",
    });
    expect(row).toMatchObject({ startTime: "20:00", endTime: "06:00" });
  });

  it("rejects a day outside 0-6", async () => {
    await expect(
      callerFor(db, fx.users.trainer).trainers.setAvailability({
        dayOfWeek: 7,
        startTime: "09:00",
        endTime: "17:00",
      }),
    ).rejects.toThrow();
  });

  it("validates input before checking the caller's role — bad input from a non-trainer is BAD_REQUEST, not FORBIDDEN", async () => {
    // .input() runs before .use(trainerOnly) in the chain, matching the
    // pre-Module-5 code where the Zod parse always ran ahead of the
    // hand-written role check inside the resolver body.
    await expect(
      callerFor(db, fx.users.mCredits).trainers.setAvailability({
        dayOfWeek: 99,
        startTime: "09:00",
        endTime: "17:00",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("trainers.removeAvailability", () => {
  it("removes the day and returns { success: true }", async () => {
    const result = await callerFor(db, fx.users.trainer).trainers.removeAvailability({
      dayOfWeek: 3,
    });
    // Note the shape: every other mutation returns { ok: true }.
    expect(result).toEqual({ success: true });

    const rows = await callerFor(db, fx.users.trainer).trainers.availability();
    expect(rows.map((r) => r.dayOfWeek)).toEqual([4]);
  });

  it("reports success even when no row existed", async () => {
    const result = await callerFor(db, fx.users.trainer).trainers.removeAvailability({
      dayOfWeek: 0,
    });
    expect(result).toEqual({ success: true });
  });

  it("validates input before checking the caller's role — bad input from a non-trainer is BAD_REQUEST, not FORBIDDEN", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).trainers.removeAvailability({ dayOfWeek: 99 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("trainers.checkAvailability", () => {
  it("reports available inside the window with no conflict", async () => {
    // Wednesday 2026-08-12, availability 06:00-20:00 for trainer one.
    // 11:00 UTC is free — their only class that day is cSoon at 15:00.
    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer.id,
      startsAt: "2026-08-12T11:00:00.000Z",
      durationMin: 60,
    });
    expect(result).toEqual({ available: true });
  });

  it("detects a clash with the trainer's existing class that day", async () => {
    // cSoon runs 15:00-16:00 UTC for trainer one.
    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer.id,
      startsAt: "2026-08-12T15:30:00.000Z",
      durationMin: 60,
    });
    expect(result).toEqual({
      available: false,
      reason: "Trainer already has a class at this time",
    });
  });

  it("reports no availability set for an unconfigured day", async () => {
    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer2.id,
      startsAt: "2026-08-12T10:00:00.000Z",
      durationMin: 60,
    });
    expect(result).toEqual({ available: false, reason: "No availability set for this day" });
  });

  it("reports outside hours when the slot starts too early", async () => {
    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer.id,
      startsAt: "2026-08-12T05:00:00.000Z", // before 06:00
      durationMin: 60,
    });
    expect(result).toEqual({ available: false, reason: "Outside availability hours" });
  });

  it("detects a clash with an existing class", async () => {
    // cSoon is trainer one's, at +6h = 15:00 UTC on the 12th.
    const [clash] = await db
      .insert(classes)
      .values({
        name: "Clash",
        room: "Studio A",
        capacity: 5,
        startsAt: "2026-08-12T16:00:00.000Z",
        durationMin: 60,
        trainerId: fx.users.trainer.id,
      })
      .returning();
    expect(clash).toBeDefined();

    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer.id,
      startsAt: "2026-08-12T16:30:00.000Z",
      durationMin: 60,
    });
    expect(result).toEqual({
      available: false,
      reason: "Trainer already has a class at this time",
    });
  });

  it("BUG-40: a class ending at or after midnight bypasses the availability window", async () => {
    // The window check compares "HH:MM" strings:
    //   startTimeStr >= availStart  &&  endTimeStr <= availEnd
    // A 23:30 class of 30 minutes ends at "00:00", which compares as <= "20:00",
    // so a slot six hours outside the trainer's hours reports as available.
    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer.id,
      startsAt: "2026-08-12T23:30:00.000Z", // availability is 06:00-20:00
      durationMin: 30,
    });
    expect(result).toEqual({ available: true });
  });

  it("BUG-40: the same slot is correctly rejected when it does not cross midnight", async () => {
    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer.id,
      startsAt: "2026-08-12T21:00:00.000Z",
      durationMin: 30, // ends 21:30, no wrap
    });
    expect(result).toEqual({ available: false, reason: "Outside availability hours" });
  });

  it("uses UTC for the day-of-week, not local time", async () => {
    // Availability is keyed on getUTCDay(). Wednesday = 3 is configured;
    // trainer two has nothing configured at all, so any day reports unset.
    const result = await callerFor(db, fx.users.admin).trainers.checkAvailability({
      trainerId: fx.users.trainer.id,
      startsAt: "2026-08-15T10:00:00.000Z", // Saturday = 6, not configured
      durationMin: 60,
    });
    expect(result).toEqual({ available: false, reason: "No availability set for this day" });
  });

  it("allows admins as well as trainers, with a different message", async () => {
    await expect(
      callerFor(db, fx.users.mCredits).trainers.checkAvailability({
        trainerId: fx.users.trainer.id,
        startsAt: hoursFromNow(50),
        durationMin: 60,
      }),
    ).rejects.toThrow("Staff only.");
  });
});
