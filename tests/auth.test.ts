import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./helpers/testDb";
import { seedFixture, FROZEN_NOW, type Fixture } from "./helpers/fixture";
import { callerFor, anonCaller } from "./helpers/caller";
import { sessions, users } from "@/db/schema";
import { hashPassword, verifyPassword } from "@/lib/password";

/**
 * auth.login and auth.logout call `cookies()` from next/headers, which only
 * exists inside a real Next.js request. We stand in a minimal cookie jar so the
 * procedures can run, and assert against what they wrote to it.
 */
const cookieJar = new Map<string, { value: string; options: Record<string, unknown> }>();

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const hit = cookieJar.get(name);
      return hit ? { name, value: hit.value } : undefined;
    },
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      cookieJar.set(name, { value, options });
    },
    delete: (name: string) => {
      cookieJar.delete(name);
    },
  }),
}));

let db: TestDb;
let fx: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(FROZEN_NOW);
  cookieJar.clear();
  db = createTestDb();
  fx = await seedFixture(db);
});

afterEach(() => vi.useRealTimers());

// ---------------------------------------------------------------------------
// auth.me
// ---------------------------------------------------------------------------

describe("auth.me", () => {
  it("returns null when signed out", async () => {
    expect(await anonCaller(db).auth.me()).toBeNull();
  });

  it("returns the signed-in user", async () => {
    const me = await callerFor(db, fx.users.mCredits).auth.me();
    expect(me).toMatchObject({ id: fx.users.mCredits.id, email: "credits@test.com", role: "member" });
  });

  it("exposes passwordHash to the client", async () => {
    // The only procedure that returns the hash. Recorded as current behaviour.
    const me = await callerFor(db, fx.users.mCredits).auth.me();
    expect(me).toHaveProperty("passwordHash");
    expect(typeof me!.passwordHash).toBe("string");
  });

  it("returns a deactivated user without complaint", async () => {
    const me = await callerFor(db, fx.users.mInactive).auth.me();
    expect(me!.active).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// auth.login
// ---------------------------------------------------------------------------

describe("auth.login", () => {
  it("signs in and returns a trimmed identity", async () => {
    const result = await anonCaller(db).auth.login({
      email: "credits@test.com",
      password: "member123",
    });

    expect(result).toEqual({
      id: fx.users.mCredits.id,
      name: "Cora Credits",
      role: "member",
    });
  });

  it("creates a session row expiring in 30 days", async () => {
    await anonCaller(db).auth.login({ email: "credits@test.com", password: "member123" });

    const row = await db.select().from(sessions).where(eq(sessions.userId, fx.users.mCredits.id)).get();
    expect(row).toBeDefined();
    expect(row!.token).toHaveLength(64); // 32 random bytes as hex

    const expected = new Date(FROZEN_NOW);
    expected.setDate(expected.getDate() + 30);
    expect(row!.expiresAt).toBe(expected.toISOString());
  });

  it("sets an httpOnly session cookie", async () => {
    await anonCaller(db).auth.login({ email: "credits@test.com", password: "member123" });

    const cookie = cookieJar.get("flexfit_session");
    expect(cookie).toBeDefined();
    expect(cookie!.options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
  });

  it("lowercases the email before lookup", async () => {
    const result = await anonCaller(db).auth.login({
      email: "CREDITS@TEST.COM",
      password: "member123",
    });
    expect(result.id).toBe(fx.users.mCredits.id);
  });

  it("BUG-39: the .trim() in the body is unreachable — Zod rejects padding first", async () => {
    // The procedure does `input.email.toLowerCase().trim()`, but z.string().email()
    // has already rejected any leading/trailing whitespace. The trim can never fire.
    await expect(
      anonCaller(db).auth.login({ email: "  credits@test.com  ", password: "member123" }),
    ).rejects.toThrow(/Invalid email/);
  });

  it("gives the same message for an unknown email and a wrong password", async () => {
    const unknown = anonCaller(db).auth.login({
      email: "nobody@test.com",
      password: "member123",
    });
    const wrong = anonCaller(db).auth.login({
      email: "credits@test.com",
      password: "wrongpassword",
    });

    // Deliberate: splitting these would allow email enumeration.
    await expect(unknown).rejects.toThrow("Email or password is incorrect.");
    await expect(wrong).rejects.toThrow("Email or password is incorrect.");
  });

  it("reports deactivation only after the password checks out", async () => {
    await expect(
      anonCaller(db).auth.login({ email: "inactive@test.com", password: "member123" }),
    ).rejects.toThrow("This account has been deactivated.");

    // Wrong password on the same account yields the generic message instead.
    await expect(
      anonCaller(db).auth.login({ email: "inactive@test.com", password: "nope" }),
    ).rejects.toThrow("Email or password is incorrect.");
  });

  it("rejects a malformed email before touching the database", async () => {
    await expect(
      anonCaller(db).auth.login({ email: "not-an-email", password: "member123" }),
    ).rejects.toThrow();
  });

  it("rejects an empty password", async () => {
    await expect(
      anonCaller(db).auth.login({ email: "credits@test.com", password: "" }),
    ).rejects.toThrow();
  });

  it("BUG-31: each login adds another session and never removes the old ones", async () => {
    const caller = anonCaller(db);
    await caller.auth.login({ email: "credits@test.com", password: "member123" });
    await caller.auth.login({ email: "credits@test.com", password: "member123" });
    await caller.auth.login({ email: "credits@test.com", password: "member123" });

    const rows = await db.select().from(sessions).where(eq(sessions.userId, fx.users.mCredits.id));
    expect(rows).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// auth.register
// ---------------------------------------------------------------------------

describe("auth.register", () => {
  it("creates a member account", async () => {
    const result = await anonCaller(db).auth.register({
      email: "newbie@test.com",
      password: "secret123",
      name: "New Bie",
      phone: "+91 90000 12345",
    });

    expect(result).toEqual({ id: expect.any(Number), name: "New Bie" });

    const row = await db.select().from(users).where(eq(users.email, "newbie@test.com")).get();
    expect(row!.role).toBe("member");
    expect(row!.active).toBe(true);
  });

  it("hashes the password rather than storing it", async () => {
    await anonCaller(db).auth.register({
      email: "newbie@test.com",
      password: "secret123",
      name: "New Bie",
    });

    const row = await db.select().from(users).where(eq(users.email, "newbie@test.com")).get();
    expect(row!.passwordHash).not.toBe("secret123");
    expect(verifyPassword("secret123", row!.passwordHash)).toBe(true);
  });

  it("does NOT sign the new user in", async () => {
    await anonCaller(db).auth.register({
      email: "newbie@test.com",
      password: "secret123",
      name: "New Bie",
    });

    expect(cookieJar.get("flexfit_session")).toBeUndefined();
    const rows = await db.select().from(sessions);
    expect(rows).toHaveLength(0);
  });

  it("always assigns the member role, ignoring any attempt to escalate", async () => {
    await anonCaller(db).auth.register({
      // @ts-expect-error — role is not part of the input schema; Zod strips it.
      role: "admin",
      email: "sneaky@test.com",
      password: "secret123",
      name: "Sneaky",
    });

    const row = await db.select().from(users).where(eq(users.email, "sneaky@test.com")).get();
    expect(row!.role).toBe("member");
  });

  it("lowercases the email", async () => {
    await anonCaller(db).auth.register({
      email: "MiXeD@Test.COM",
      password: "secret123",
      name: "Mixed",
    });

    const row = await db.select().from(users).where(eq(users.email, "mixed@test.com")).get();
    expect(row).toBeDefined();
  });

  it("BUG-39: the .trim() here is unreachable too", async () => {
    await expect(
      anonCaller(db).auth.register({
        email: " padded@test.com ",
        password: "secret123",
        name: "Padded",
      }),
    ).rejects.toThrow(/Invalid email/);
  });

  it("rejects a duplicate email", async () => {
    await expect(
      anonCaller(db).auth.register({
        email: "credits@test.com",
        password: "secret123",
        name: "Impostor",
      }),
    ).rejects.toThrow("An account with that email already exists.");
  });

  it("requires a password of at least 6 characters", async () => {
    await expect(
      anonCaller(db).auth.register({
        email: "short@test.com",
        password: "12345",
        name: "Short",
      }),
    ).rejects.toThrow();
  });

  it("stores phone as null when omitted", async () => {
    await anonCaller(db).auth.register({
      email: "nophone@test.com",
      password: "secret123",
      name: "No Phone",
    });

    const row = await db.select().from(users).where(eq(users.email, "nophone@test.com")).get();
    expect(row!.phone).toBeNull();
  });

  it("does not trim the name", async () => {
    await anonCaller(db).auth.register({
      email: "spaced@test.com",
      password: "secret123",
      name: "  Padded Name  ",
    });

    const row = await db.select().from(users).where(eq(users.email, "spaced@test.com")).get();
    expect(row!.name).toBe("  Padded Name  ");
  });
});

// ---------------------------------------------------------------------------
// auth.logout
// ---------------------------------------------------------------------------

describe("auth.logout", () => {
  it("deletes the session row and clears the cookie", async () => {
    await db.insert(sessions).values({
      userId: fx.users.mCredits.id,
      token: "test-token",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    cookieJar.set("flexfit_session", { value: "test-token", options: {} });

    const result = await callerFor(db, fx.users.mCredits, "test-token").auth.logout();

    expect(result).toEqual({ ok: true });
    expect(await db.select().from(sessions).get()).toBeUndefined();
    expect(cookieJar.get("flexfit_session")).toBeUndefined();
  });

  it("succeeds even when the token matches no session", async () => {
    const result = await callerFor(db, fx.users.mCredits, "ghost-token").auth.logout();
    expect(result).toEqual({ ok: true });
  });

  it("requires sign-in", async () => {
    await expect(anonCaller(db).auth.logout()).rejects.toThrow("Sign in required.");
  });
});

// ---------------------------------------------------------------------------
// password helpers
// ---------------------------------------------------------------------------

describe("lib/password", () => {
  it("round-trips a password", () => {
    const stored = hashPassword("correct horse");
    expect(verifyPassword("correct horse", stored)).toBe(true);
    expect(verifyPassword("wrong horse", stored)).toBe(false);
  });

  it("salts, so the same password hashes differently each time", () => {
    expect(hashPassword("same")).not.toBe(hashPassword("same"));
  });

  it("returns false for a malformed stored value", () => {
    expect(verifyPassword("anything", "no-colon-here")).toBe(false);
    expect(verifyPassword("anything", "")).toBe(false);
  });
});
