import {
  users,
  membershipPlans,
  memberships,
  classes,
  bookings,
  companies,
  companyMembers,
  notifications,
  trainerAvailability,
} from "@/db/schema";
import { hashPassword } from "@/lib/password";
import type { TestDb } from "./testDb";

/**
 * Every test freezes the clock here. Booking rules are all relative to "now"
 * (is this class more than 12 hours away?), so without a fixed instant the
 * same test would pass today and fail next week.
 *
 * 2026-08-12 is a Wednesday (day 3), which matters for trainer availability.
 */
export const FROZEN_NOW = new Date("2026-08-12T09:00:00.000Z");

/** Hours from the frozen now, as an ISO string. */
export function hoursFromNow(h: number): string {
  return new Date(FROZEN_NOW.getTime() + h * 3_600_000).toISOString();
}

/** Days from the frozen now, as a date-only string (YYYY-MM-DD). */
export function daysFromNow(d: number): string {
  return new Date(FROZEN_NOW.getTime() + d * 86_400_000).toISOString().slice(0, 10);
}

/**
 * NOTE: columns that default to SQL CURRENT_TIMESTAMP (bookedAt, createdAt)
 * are filled by SQLite itself, which does NOT respect the faked JS clock.
 * Anywhere ordering matters — waitlist position, promotion order — the
 * fixture sets the value explicitly.
 */
export async function seedFixture(db: TestDb) {
  const [admin, trainer, trainer2, mCredits, mUnlimited, mNone, mInactive, mCorp, mExpired] =
    await db
      .insert(users)
      .values([
        { email: "admin@test.com", passwordHash: hashPassword("admin123"), name: "Admin User", phone: "+91 90000 00001", role: "admin" },
        { email: "trainer@test.com", passwordHash: hashPassword("trainer123"), name: "Trainer One", phone: "+91 90000 00002", role: "trainer" },
        { email: "trainer2@test.com", passwordHash: hashPassword("trainer123"), name: "Trainer Two", phone: "+91 90000 00003", role: "trainer" },
        { email: "credits@test.com", passwordHash: hashPassword("member123"), name: "Cora Credits", phone: "+91 90000 00004", role: "member" },
        { email: "unlimited@test.com", passwordHash: hashPassword("member123"), name: "Uma Unlimited", phone: "+91 90000 00005", role: "member" },
        { email: "none@test.com", passwordHash: hashPassword("member123"), name: "Noel None", phone: "+91 90000 00006", role: "member" },
        { email: "inactive@test.com", passwordHash: hashPassword("member123"), name: "Ivy Inactive", phone: "+91 90000 00007", role: "member", active: false },
        { email: "corp@test.com", passwordHash: hashPassword("member123"), name: "Carl Corp", phone: "+91 90000 00008", role: "member" },
        { email: "expired@test.com", passwordHash: hashPassword("member123"), name: "Ed Expired", phone: "+91 90000 00009", role: "member" },
      ])
      .returning();

  const [creditPlan, unlimitedPlan, retiredPlan] = await db
    .insert(membershipPlans)
    .values([
      { name: "Credit Pack", description: "10 credits, 90 days.", priceCents: 350000, durationDays: 90, classCredits: 10 },
      { name: "Unlimited Monthly", description: "Unlimited, 30 days.", priceCents: 450000, durationDays: 30, classCredits: 999 },
      { name: "Retired Plan", description: "Closed to new signups.", priceCents: 200000, durationDays: 30, classCredits: 5, active: false },
    ])
    .returning();

  const [msCredits, msUnlimited, msInactive, msExpired] = await db
    .insert(memberships)
    .values([
      { userId: mCredits.id, planId: creditPlan.id, startDate: daysFromNow(-10), endDate: daysFromNow(80), creditsRemaining: 10, status: "active" },
      { userId: mUnlimited.id, planId: unlimitedPlan.id, startDate: daysFromNow(-5), endDate: daysFromNow(25), creditsRemaining: 999, status: "active" },
      { userId: mInactive.id, planId: creditPlan.id, startDate: daysFromNow(-10), endDate: daysFromNow(80), creditsRemaining: 10, status: "active" },
      { userId: mExpired.id, planId: creditPlan.id, startDate: daysFromNow(-100), endDate: daysFromNow(-10), creditsRemaining: 4, status: "expired" },
    ])
    .returning();

  const [cFuture, cSoon, cVerySoon, cPast, cCancelled, cFull, cSameName, cCostly] = await db
    .insert(classes)
    .values([
      // +48h: comfortably outside every window. The default "happy path" target.
      { name: "Sunrise Yoga", description: "Morning flow.", trainerId: trainer.id, room: "Studio A", capacity: 2, startsAt: hoursFromNow(48), durationMin: 60, creditCost: 1 },
      // +6h: outside the 4h reschedule window, inside the 12h free-cancel window.
      { name: "HIIT Circuit", description: "Intervals.", trainerId: trainer.id, room: "Studio B", capacity: 5, startsAt: hoursFromNow(6), durationMin: 60, creditCost: 1 },
      // +2h: inside the 4h reschedule window.
      { name: "Spin 45", description: "Sprints.", trainerId: trainer2.id, room: "Spin Room", capacity: 5, startsAt: hoursFromNow(2), durationMin: 45, creditCost: 1 },
      // -24h: already started.
      { name: "Power Vinyasa", description: "Past class.", trainerId: trainer.id, room: "Studio A", capacity: 5, startsAt: hoursFromNow(-24), durationMin: 60, creditCost: 1 },
      { name: "Boxing Fundamentals", description: "Cancelled class.", trainerId: trainer2.id, room: "Studio B", capacity: 5, startsAt: hoursFromNow(72), durationMin: 60, creditCost: 1, cancelled: true },
      // capacity 1, filled below -> every further booking waitlists.
      { name: "Mobility & Recovery", description: "Full class.", trainerId: trainer.id, room: "Studio A", capacity: 1, startsAt: hoursFromNow(48), durationMin: 60, creditCost: 1 },
      // Same name as cFuture -> the only valid reschedule target for it.
      { name: "Sunrise Yoga", description: "Later session.", trainerId: trainer2.id, room: "Studio A", capacity: 5, startsAt: hoursFromNow(96), durationMin: 60, creditCost: 1 },
      // costs 5 credits -> Cora (10) can afford, others cannot after spending.
      { name: "Advanced Spin", description: "Expensive.", trainerId: trainer2.id, room: "Spin Room", capacity: 5, startsAt: hoursFromNow(48), durationMin: 60, creditCost: 5 },
    ])
    .returning();

  // Uma occupies the single seat in cFull. bookedAt is explicit so waitlist
  // ordering is deterministic (see note above).
  const [bFullSeat, bPastAttended] = await db
    .insert(bookings)
    .values([
      { classId: cFull.id, userId: mUnlimited.id, membershipId: msUnlimited.id, status: "booked", creditsUsed: 1, bookedAt: "2026-08-10 09:00:00" },
      { classId: cPast.id, userId: mCredits.id, membershipId: msCredits.id, status: "attended", creditsUsed: 1, bookedAt: "2026-08-10 09:05:00" },
    ])
    .returning();

  const [company, inactiveCompany] = await db
    .insert(companies)
    .values([
      { name: "TestCorp", contactEmail: "hr@testcorp.test", creditPoolBalance: 10, active: true },
      { name: "DormantCo", contactEmail: "hr@dormant.test", creditPoolBalance: 50, active: false },
    ])
    .returning();

  await db.insert(companyMembers).values([{ userId: mCorp.id, companyId: company.id }]);

  await db.insert(trainerAvailability).values([
    // Wednesday = 3, the frozen day.
    { trainerId: trainer.id, dayOfWeek: 3, startTime: "06:00", endTime: "20:00" },
    { trainerId: trainer.id, dayOfWeek: 4, startTime: "08:00", endTime: "12:00" },
  ]);

  await db.insert(notifications).values([
    { userId: mCredits.id, type: "announcement", title: "Unread one", message: "First.", read: false, createdAt: "2026-08-11 10:00:00" },
    { userId: mCredits.id, type: "announcement", title: "Unread two", message: "Second.", read: false, createdAt: "2026-08-11 11:00:00" },
    { userId: mCredits.id, type: "class_cancelled", title: "Already read", message: "Third.", read: true, createdAt: "2026-08-11 12:00:00" },
    { userId: mUnlimited.id, type: "announcement", title: "For Uma", message: "Hers.", read: false, createdAt: "2026-08-11 13:00:00" },
  ]);

  return {
    users: { admin, trainer, trainer2, mCredits, mUnlimited, mNone, mInactive, mCorp, mExpired },
    plans: { creditPlan, unlimitedPlan, retiredPlan },
    memberships: { msCredits, msUnlimited, msInactive, msExpired },
    classes: { cFuture, cSoon, cVerySoon, cPast, cCancelled, cFull, cSameName, cCostly },
    bookings: { bFullSeat, bPastAttended },
    companies: { company, inactiveCompany },
  };
}

export type Fixture = Awaited<ReturnType<typeof seedFixture>>;
