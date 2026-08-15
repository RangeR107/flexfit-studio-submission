# FlexFit Studio — current behaviour

A specification of what the application does **today**, written before any refactoring.

Nobody supplied a feature list; this was reconstructed by reading all 40 source files, running
the app across every route and role, and querying the database directly. It is the reference
the characterization suite in `tests/` is written from, and the contract the refactor must not
break.

> Every behaviour described below was re-verified against the source tree after all 9 refactor
> modules landed. File-path references were updated where code moved; substantive claims were
> re-checked and are unchanged except where noted inline. See [`REFACTOR.md`](./REFACTOR.md) for
> what actually moved and why.

> **This describes behaviour, not intent.** Where the code does something surprising or plainly
> wrong, that is recorded here as behaviour, flagged inline, and cross-referenced to
> [`BUGS.md`](./BUGS.md). Defects are documented, never corrected — see the policy in that file.

---

# 1. How to read this

## Access levels

Every procedure is built on one of five gates, defined in `src/server/trpc/procedures.ts`. The
gate **is** the authorisation rule — there is no separate permissions layer.

| Gate | Requirement | Rejection |
|---|---|---|
| `publicProcedure` | none | — |
| `protectedProcedure` | signed in | `UNAUTHORIZED` · *"Sign in required."* |
| `staffProcedure` | role is `admin` or `trainer` | `FORBIDDEN` · *"Staff only."* |
| `adminProcedure` | role is `admin` | `FORBIDDEN` · *"Admins only."* |
| `trainerProcedure` | role is `trainer` | `FORBIDDEN` · *"Only trainers can access this."* |

`staffProcedure`, `adminProcedure` and `trainerProcedure` all extend `protectedProcedure`, so a
signed-out caller gets *"Sign in required."* rather than the role message.

**One procedure ignores this system** and checks `ctx.user.role` by hand inside the function
body — `trainers.checkAvailability`, which accepts `trainer` **or** `admin` and throws `FORBIDDEN`
· *"Staff only."*. The other four `trainers.*` procedures use `trainerProcedure` — originally all
five did their own hand-written check; see [`REFACTOR.md`](./REFACTOR.md).

## Identity

Resolved once per request by `createContext`:

```
cookie "flexfit_session" → sessions row → joined users row → ctx.user
```

If the cookie is absent, unknown, or `sessions.expiresAt` is in the past, `ctx.user` is `null`.
`users.active` is **not** consulted here — only at login (see [BUG-11](./BUGS.md)).

## Error contract

Errors are `TRPCError` with a `code` and a `message`. **Both are observable behaviour** — several
pages render `error.message` directly to the user. Message strings in this document are exact,
including trailing full stops.

## Date and time handling

There is no date type. Every timestamp is `text`, in one of three formats
([BUG-34](./BUGS.md)):

| Shape | Example | Written by |
|---|---|---|
| Full ISO | `2026-08-05T07:30:00.000Z` | JavaScript `toISOString()` |
| SQL datetime | `2026-08-08 16:55:23` | SQLite `CURRENT_TIMESTAMP` |
| Date only | `2026-08-08` | `.slice(0, 10)` |

Comparisons are string comparisons and work only because each currently pairs like with like.
`CURRENT_TIMESTAMP` has **one-second resolution**, which is why waitlist ordering is broken
([BUG-12](./BUGS.md)).

## Recurring concepts

**Credits** are the currency. Plans grant them, booking spends them, timely cancellation
refunds them.

**999 means unlimited.** Not a flag — the literal number, defined once as `UNLIMITED_CREDITS` in
`domain/credits.ts` and checked via its `isUnlimited()` helper in five places (two UI files, three
call sites in `bookings.ts`). A membership at `>= 999` is never decremented and never refunded.
Nothing prevents a plan being created with 1000 (also unlimited) or 998 (a silent countdown).
Before the refactor the same five places each compared `>= 999` inline, with two of them
hardcoding the raw number instead of importing the constant — see [`REFACTOR.md`](./REFACTOR.md).

**Policy windows**, all separately defined:

| Constant | Value | Where | Governs |
|---|---|---|---|
| `FREE_CANCELLATION_HOURS` | 12 | `domain/policy.ts` | credit refund on personal cancel |
| `FREE_RESCHEDULE_HOURS` | 4 | `domain/policy.ts` | how late you may reschedule |
| `CORPORATE_FREE_CANCELLATION_HOURS` | 24 | `domain/policy.ts` | credit refund on corporate cancel |
| `SESSION_DAYS` | 30 | `auth.ts` | session lifetime |

All three windows were gathered into one file so they're visible side by side — they remain
**three distinct values** with three distinct meanings, not accidentally-triplicated code.

**No transactions exist anywhere.** Every multi-step operation is separate statements.

**Reachability.** 20 of the 65 procedures have no caller in the UI. Each is marked
**`NO UI`** below. They are still live over HTTP and are part of the behaviour contract.

---

# 2. Authentication — `auth`

## `auth.me` · public · query

**Input** none · **Output** the full `users` row, or `null`.

Deliberately public so the navbar can ask "is anyone signed in?" without erroring. Returns the
entire row **including `passwordHash`** — the only procedure that leaks it.

## `auth.login` · public · mutation

**Input** `{ email: string (email format), password: string (min 1) }`

**Output** `{ id, name, role }`

**Behaviour**
1. Email is lowercased and trimmed before lookup.
2. Password verified with `scrypt` + `timingSafeEqual`.
3. On success: 32 random bytes → hex token → new `sessions` row, `expiresAt` = now + 30 days.
4. Cookie `flexfit_session` set `httpOnly`, `sameSite: lax`, `path: /`, expiring with the session.

**Errors**

| Condition | Code | Message |
|---|---|---|
| No such email **or** wrong password | `UNAUTHORIZED` | *"Email or password is incorrect."* |
| Correct credentials, `active = false` | `FORBIDDEN` | *"This account has been deactivated."* |

**Rules worth preserving**
- The combined message for "no user" and "bad password" is **intentional** — splitting it would
  let an attacker enumerate registered emails.
- `active` is checked **after** the password, so only someone with valid credentials learns the
  account is deactivated.

**Edge cases**
- Logging in repeatedly creates a new session each time; old ones are never removed
  ([BUG-31](./BUGS.md)).
- Existing sessions survive deactivation ([BUG-11](./BUGS.md)).

## `auth.register` · public · mutation · **NO UI**

**Input** `{ email (email), password (min 6), name (min 1), phone? }`
**Output** `{ id, name }`

Email lowercased and trimmed. Role hardcoded to `"member"` — self-promotion impossible.

**Errors** · existing email → `CONFLICT` · *"An account with that email already exists."*

**Edge cases**
- **Does not sign the user in.** No session, no cookie.
- No sign-up screen exists. Accounts only come from the seed.
- `name` is not trimmed.
- Minimum password length is 6 here but 1 at login — the rules live in two places.

## `auth.logout` · protected · mutation

Deletes the session matching `ctx.token`, then clears the cookie. Returns `{ ok: true }`.
Succeeds even if the token matches no row.

---

# 3. Members — `members`

## `members.profile` · protected · query

**Output**
```ts
{ id, name, email, phone, role,
  membership: { id, status, startDate, endDate, creditsRemaining, planName, planCredits } | null,
  classesAttended: number }
```

**Behaviour** — the membership is chosen by:

```ts
.where(eq(memberships.userId, ctx.user.id))
.orderBy(desc(memberships.endDate))
.get()
```

`classesAttended` counts bookings with status exactly `attended`.

**Rules worth preserving**
- **No filter on `status` or expiry.** This is a *different* definition of "your membership"
  from the one booking uses ([BUG-25](./BUGS.md)).
- Selection is by **furthest expiry date**, not most recent purchase — so a long-dated plan
  permanently masks every shorter one bought later ([BUG-03](./BUGS.md)).

**Edge cases**
- No memberships → `membership: null`, dashboard shows "No active membership".
- A `cancelled` or `expired` membership still displays, with its credit balance.

## `members.updateProfile` · protected · mutation · **NO UI**

**Input** `{ name?: string (min 1), phone?: string | null }` · **Output** the updated row.

The validated input object is passed straight to `.set(input)`. Calling with `{}` produces an
empty `SET` clause, which Drizzle rejects.

## `members.search` · staff · query

**Input** `{ q: string = "", limit: number = 50 }` · **Output** `{ id, name, email, phone, role, active }[]`

Matches `name` **or** `email` with `%q%`.

**Edge cases**
- **Empty `q` returns every user**, up to `limit` — including trainers and admins. Used by the
  company member-linking screen, which therefore lists staff as candidates.
- No ordering clause; row order is whatever SQLite returns.

## `members.byId` · staff · query

**Input** `{ id: number }` · **Output** the user row **without `passwordHash`**, plus
`memberships[]` (each with `planName`), ordered by `startDate` descending.

**Errors** · not found → `NOT_FOUND` · *"Member not found."*

Note the ordering is by **start** date here, while `profile` orders by **end** date. The kiosk
reads `memberships[0]` from this list to decide whether to show its expiry and credit warnings.

## `members.setActive` · admin · mutation · **NO UI**

**Input** `{ id, active }` · **Output** updated row. No existence check — a missing id returns
`undefined`. Only affects future logins ([BUG-11](./BUGS.md)).

## `members.setRole` · admin · mutation · **NO UI**

**Input** `{ id, role: "member" | "trainer" | "admin" }` · **Output** updated row.
No existence check, no guard against demoting the last admin.

## `members.lookupByEmailOrPhone` · staff · query

**Input** `{ query: string }` · **Output** a single `{ id, name, email, phone, role, active }`

Powers the kiosk. Matches `email` **or** `phone` with `%query%` and takes the **first** row.

**Errors** · no match, or the match is not a `member` → `NOT_FOUND` · *"Member not found."*

**Edge cases**
- Substring matching with no ordering: typing `9` matches any member with a 9 in their phone,
  and staff get an arbitrary one with no indication others matched ([BUG-28](./BUGS.md)).
- If the first match is a trainer or admin, the result is `NOT_FOUND` — even when a genuine
  member also matched.
- `phone` is nullable; `LIKE` against `NULL` yields `NULL`, so those rows never match.

---

# 4. Plans and subscription — `plans`

## `plans.list` · public · query

**Input** `{ includeInactive: boolean = false }` (whole argument optional)
**Output** all `membershipPlans` columns.

Fetches every row, then filters on `active` **in JavaScript**. No ordering.

## `plans.subscribe` · protected · mutation

**Input** `{ planId: number, method: "card"|"cash"|"upi"|"transfer" = "card" }`
**Output** the created `memberships` row.

**Behaviour**
1. Load plan → `NOT_FOUND` · *"Plan not found."*
2. Inactive plan → `BAD_REQUEST` · *"This plan is no longer available."*
3. Insert membership: `startDate` = today, `endDate` = today + `durationDays`,
   `creditsRemaining` = `plan.classCredits`, `status` = `active`.
4. Insert payment: `amountCents` = plan price, `status` = **`"paid"`**,
   `reference` = `PAY-${Date.now()}`.

**Rules worth preserving**
- **No payment is taken.** The record is written as `paid` immediately, for every method
  including `cash` ([BUG-24](./BUGS.md)). `pending` and `failed` are unreachable at runtime.
- **No check for an existing membership.** Every call creates another one
  ([BUG-04](./BUGS.md) — one seeded account holds 57).
- **Not restricted to members.** Trainers and admins can subscribe.

**Edge cases**
- `addDays` parses an ISO date as UTC, mutates in local time, then re-serialises as UTC — it can
  land a day early west of UTC.
- Duplicate memberships each write a `paid` payment, inflating every revenue report.

## `plans.create` · admin · mutation · **NO UI**

**Input** `{ name (min 1), description?, priceCents (int ≥ 0), durationDays (int > 0), classCredits (int ≥ 0) = 0 }`
**Output** created row. `active` defaults to `true`. Nothing special-cases 999.

## `plans.setActive` · admin · mutation · **NO UI**

**Input** `{ id, active }` · **Output** updated row. No existence check. Deactivating does not
affect memberships already sold.

---

# 5. Classes — `classes`

## `classes.list` · public · query

**Input** `{ from?: string, to?: string, includeCancelled: boolean = false }` (all optional)

**Output** per class: `id, name, description, room, capacity, startsAt, durationMin, creditCost,
cancelled, trainerName, booked, spotsLeft, full`

**Behaviour**
- `from`/`to` filter on `startsAt` with `>=` / `<=` as **string** comparison.
- `trainerName` comes from a `leftJoin`, so it is `null` for unassigned classes.
- `booked` counts bookings with status exactly `'booked'` via a correlated subquery.
- `spotsLeft = max(0, capacity − booked)`; `full = booked >= capacity`.
- Ordered by `startsAt` ascending.

**Rules worth preserving**
- `booked` counts **only** `'booked'` — not `attended`, not `waitlisted`. Checking members in
  therefore increases `spotsLeft` ([BUG-05](./BUGS.md)).
- Corporate bookings are **not** counted at all ([BUG-19](./BUGS.md)).
- This query's subquery **is** correctly correlated, because the `leftJoin` causes Drizzle to
  emit qualified column names. Contrast `admin.classUtilisation`, which has no join and is
  therefore broken ([BUG-37](./BUGS.md)). **Removing this join changes the numbers.**

**Edge cases**
- With no `from`, past classes are included — this is how the app produces its full listing.
- Cancelled classes are excluded unless `includeCancelled` is true.

## `classes.byId` · public · query · **NO UI**

**Input** `{ id }` · **Output** the class row plus `roster[]` of
`{ bookingId, status, memberName, memberEmail }`.

**Errors** · `NOT_FOUND` · *"Class not found."*
The roster is unfiltered — cancelled bookings included — and unordered. Public: **anyone,
signed in or not, can read the full roster with member email addresses.**

## `classes.create` · staff · mutation · **NO UI**

**Input** `{ name (min 1), description?, trainerId?, room (min 1), capacity (int > 0), startsAt (string), durationMin (int > 0) = 60, creditCost (int ≥ 0) = 1 }`

`startsAt` is any string — no format validation. `trainerId` is not checked to exist or to be a
trainer. No overlap or availability check (`trainers.checkAvailability` exists but is never
called).

## `classes.update` · staff · mutation · **NO UI**

**Input** `{ id, name?, room?, capacity?, startsAt?, trainerId? }` · **Output** updated row.

**Errors** · `NOT_FOUND` · *"Class not found."*

**Edge cases**
- `capacity` can be lowered **below** the number of confirmed bookings. Nobody is bumped; the
  class is simply over capacity and `spotsLeft` clamps to 0.
- `startsAt` can be moved with no notification to anyone booked.
- Cannot edit `description`, `durationMin`, `creditCost` or `cancelled`.

## `classes.cancel` · admin · mutation · **NO UI**

**Input** `{ id }` · **Output** the updated class.

Sets `cancelled = true`, then bulk-updates every booking on that class with status `'booked'`
to `cancelled`, stamping `cancelledAt`.

**Errors** · `NOT_FOUND` · *"Class not found."*

**Rules worth preserving**
- **No credits are refunded** to anyone ([BUG-29](./BUGS.md)).
- **No notifications are sent**, despite `class_cancelled` existing as a notification type.
- `waitlisted` bookings are left untouched, still pointing at a dead class.
- Corporate bookings on the class are untouched.

---

# 6. Bookings — `bookings`

The core domain.

## `bookings.mine` · protected · query

**Input** `{ includePast: boolean = false }` (whole argument optional)

**Output** per booking: `id, status, creditsUsed, bookedAt, classId, className, room, startsAt,
durationMin, cancelled`

Joined to `classes`, ordered by `startsAt` ascending. When `includePast` is false, rows are
filtered **in JavaScript** against `new Date()` at request time.

**Rules worth preserving**
- **No status filter.** Cancelled and attended bookings are returned, and the dashboard renders
  them under "Upcoming bookings" ([BUG-10](./BUGS.md) — confirmed in browser).
- Filtering happens after fetching every row.

## `bookings.book` · protected · mutation

**Input** `{ classId: number }` · **Output** the created `bookings` row.

**Behaviour** — seven gates, in this order. **The order is behaviour**: it decides which error
surfaces when several conditions fail at once.

| # | Check | Failure |
|---|---|---|
| 1 | class exists | `NOT_FOUND` · *"Class not found."* |
| 2 | not cancelled | `BAD_REQUEST` · *"This class has been cancelled."* |
| 3 | `hoursUntil(startsAt) > 0` | `BAD_REQUEST` · *"This class has already started."* |
| 4 | no existing `booked`/`waitlisted` row for this user + class | `CONFLICT` · *"You are already on the list for this class."* |
| 5 | an active membership exists | `FORBIDDEN` · *"An active membership is required to book classes."* |
| 6 | enough credits, unless unlimited | `FORBIDDEN` · *"Not enough class credits remaining."* |
| 7 | count confirmed bookings → decide full | *(branches, no error)* |

Then:

```ts
status:      isFull ? "waitlisted" : "booked"
creditsUsed: isFull ? 0            : cls.creditCost
// credits deducted only when  !isFull && !unlimited
```

"Active membership" means `status = 'active'` **and** `endDate >= today`, taking the one with
the latest `endDate`.

**Rules worth preserving**
- **Waitlisting is free** — `creditsUsed: 0`. Charging happens on promotion.
- **But credits are still required to join a waitlist**, because gate 6 runs before gate 7
  ([BUG-06](./BUGS.md)).
- **Cancelled bookings do not block rebooking** — gate 4 checks only `booked`/`waitlisted`.
- Unlimited memberships are never decremented, so the balance stays at 999 forever.
- Capacity counts only `'booked'`, so checking members in re-opens a full class
  ([BUG-05](./BUGS.md)).
- `users.active` is not consulted.
- Not a transaction — booking and deduction are separate statements.

**Edge cases**
- Exactly at capacity → waitlisted. `>=`, not `>`.
- `creditCost: 0` classes still require an active membership.
- Two simultaneous callers can both pass gate 7 and both be confirmed.

## `bookings.cancel` · protected · mutation

**Input** `{ bookingId: number }` · **Output** `{ ok: true, refunded: boolean }`

**Behaviour**
1. Load booking joined to its class → `NOT_FOUND` · *"Booking not found."*
2. Caller must be the owner **or** staff → `FORBIDDEN` · *"You cannot cancel this booking."*
3. Status must be `booked` or `waitlisted` → `BAD_REQUEST` · *"This booking is no longer active."*
4. `refundable = hoursUntil(class.startsAt) >= 12 && booking.creditsUsed > 0`
5. Set `cancelled` + `cancelledAt` (ISO).
6. If refundable **and** a `membershipId` exists: load it, and if `creditsRemaining < 999`, add
   `creditsUsed` back.
7. **Only if the cancelled booking was `booked`**, promote the longest-waiting waitlisted member
   on that class: set `booked`, `creditsUsed = class.creditCost`, and if they have a membership
   with `creditsRemaining < 999`, deduct with `Math.max(0, …)`.

**Rules worth preserving**
- Unlimited members are never refunded — correct, they never paid.
- Cancelling a **waitlisted** booking promotes nobody, since no seat was freed.
- Late cancellation still frees the seat and still promotes; only the refund is forfeited.
- **Staff may cancel anyone's booking**, and the same 12-hour rule applies — there is no
  override.

**Promotion defects, all preserved**
- Charges without checking affordability, clamping at zero ([BUG-07](./BUGS.md)) — note the
  corporate equivalent **does** check first.
- Sends no notification ([BUG-08](./BUGS.md)).
- Does not verify the promoted member's membership is still active or unexpired
  ([BUG-09](./BUGS.md)).
- "Longest waiting" is decided by `bookedAt`, which is tied across rows
  ([BUG-12](./BUGS.md)).

## `bookings.markAttended` · staff · mutation

**Input** `{ bookingId, source: "front_desk"|"kiosk"|"app" = "front_desk" }` · **Output** `{ ok: true }`

Requires status exactly `booked` → otherwise `BAD_REQUEST` · *"Only confirmed bookings can be
checked in."* Sets `attended` and inserts a `checkins` row with the given `source`.

**Errors** · missing booking → `NOT_FOUND` · *"Booking not found."*

**Edge cases**
- Waitlisted members cannot be checked in.
- **No time window** — a class weeks away or long past is accepted ([BUG-30](./BUGS.md)).
- **No undo** exists, and the status change frees a capacity slot ([BUG-05](./BUGS.md)).

## `bookings.rosterFor` · staff · query

**Input** `{ classId }` · **Output** `{ bookingId, status, memberId, memberName, memberEmail,
bookedAt }[]`, ordered by `bookedAt` ascending.

All statuses included — cancelled bookings appear on the roster. Corporate bookings do not.

## `bookings.upcomingForMember` · staff · query

**Input** `{ userId, hoursAhead: number = 2 }`

**Output** `{ bookingId, bookingStatus, classId, className, room, startsAt, durationMin,
capacity, trainerId, trainerName }[]`

Filters to status `booked`, class not cancelled, and `now <= startsAt <= now + hoursAhead`, using
ISO strings on both sides. Ordered by `startsAt`. Drives the kiosk.

## `bookings.checkinCountFor` · staff · query

**Input** `{ classId }` · **Output** `{ count: number }`

Counts `checkins` **inner-joined to `bookings`** on `bookingId`.

**Edge case** · corporate check-ins are written with `bookingId: null` and can therefore never
be counted ([BUG-20](./BUGS.md)).

## `bookings.waitlisted` · protected · query

**Input** none · **Output** `{ bookingId, classId, className, room, startsAt, durationMin,
capacity, bookedAt, position }[]`

Your `waitlisted` bookings, ordered by class start. `position` is computed **per row** as
`count(waitlisted bookings on that class with bookedAt < yours) + 1`.

**Edge cases**
- N+1 query — one extra round trip per waitlisted booking.
- `bookedAt` ties make the count 0 for everyone, so **every position reports `#1`**
  ([BUG-12](./BUGS.md)).
- Cancelled classes are not excluded.

---

# 7. Rescheduling — `reschedules`

## `reschedules.reschedule` · protected · mutation

**Input** `{ fromBookingId: number, toClassId: number }`
**Output** `{ ok: true, newBooking, newStatus: "booked" | "waitlisted" }`

**Behaviour** — ten gates, in order:

| # | Check | Failure message |
|---|---|---|
| 1 | booking exists | *"Booking not found."* (`NOT_FOUND`) |
| 2 | caller owns it | *"You cannot reschedule this booking."* (`FORBIDDEN`) |
| 3 | status is `booked` or `waitlisted` | *"This booking is no longer active."* |
| 4 | `hoursUntil(original) >= 4` | *"You can only reschedule up to 4 hours before the class starts."* |
| 5 | target exists | *"Target class not found."* (`NOT_FOUND`) |
| 6 | `target.name === original.name` | *"You can only reschedule to a class with the same name."* |
| 7 | target is a different class | *"You are already booked for this class."* |
| 8 | `hoursUntil(target) > 0` | *"This class has already started."* |
| 9 | target not cancelled | *"This class has been cancelled."* |
| 10 | no active booking on target | *"You already have an active booking for this class."* (`CONFLICT`) |

Unmarked codes are `BAD_REQUEST`. Then: count confirmed bookings on the target, insert a new
booking carrying `creditsUsed` **unchanged** from the original, cancel the original, and write a
`reschedules` row.

**Rules worth preserving**
- **No credits are charged or refunded** — the cost transfers.
- Rescheduling a **waitlisted** booking is permitted (gate 3 allows it).
- Ownership is required — staff cannot reschedule on a member's behalf.
- "Same class" is a **string comparison on `name`** ([BUG-17](./BUGS.md)).

**Defects preserved**
- A dead database round trip fetches `membership` and never uses it ([BUG-16](./BUGS.md)).
- Cancelling the original **does not promote** anyone from its waitlist, unlike
  `bookings.cancel` ([BUG-13](./BUGS.md)).
- Into a full target you become `waitlisted` while keeping `creditsUsed > 0` — an invariant
  that holds nowhere else — and a later promotion charges you **again** ([BUG-14](./BUGS.md)).
- The 4-hour window guards only the class being left; the target may start in one minute
  ([BUG-15](./BUGS.md)).

## `reschedules.history` · protected · query

**Input** none · **Output** `{ id, rescheduledAt, fromClassName, fromClassTime, fromClassRoom,
toClassName, toClassTime, toClassRoom }[]`, newest first.

`fromClassName` comes from a join; every other class field comes from a correlated subquery.
Mixed styles, same result.

## `reschedules.validateReschedule` · protected · query · **NO UI**

**Input** `{ fromBookingId, toClassId }` · **Output** `{ valid: false, reason: string }` or
`{ valid: true, targetIsFull: boolean }`

Reproduces all ten gates of `reschedule` in the same order, returning instead of throwing. The
`reason` strings currently match the thrown messages **exactly**, with nothing enforcing it
([BUG-18](./BUGS.md)). No page calls it — the modal calls the mutation and displays whatever
error returns.

---

# 8. Corporate bookings — `corporateBookings` · **entire router NO UI**

A parallel booking engine spending from `companies.creditPoolBalance` instead of a personal
membership. **No page in the application calls any of it** ([BUG-21](./BUGS.md)) — but it is
live over HTTP and part of the contract.

Its own window: `CORPORATE_FREE_CANCELLATION_HOURS = 24`.

## `corporateBookings.mine` · protected · query
Same shape as `bookings.mine` plus `companyName`, reading `corporate_bookings`. Same
JavaScript-side past filter, same absence of a status filter.

## `corporateBookings.book` · protected · mutation
Same seven gates as `bookings.book`, with two differences:
- Gate 5 requires a link to an **active** company → `FORBIDDEN` · *"You are not linked to an active company."*
- Gate 6 checks the pool → `FORBIDDEN` · *"Your company does not have enough credits."*

**There is no unlimited concept** — the 999 rule does not exist here, so the pool is always
decremented on a confirmed booking. Capacity counts only `corporate_bookings`, independently of
personal ones ([BUG-19](./BUGS.md)).

If a member belongs to more than one active company, `.get()` picks an arbitrary one.

## `corporateBookings.cancel` · protected · mutation
Mirrors `bookings.cancel` with the 24-hour window and no unlimited check.

**The promotion path differs materially:**

```ts
// corporate — refuses to overdraw; the member is promoted FREE if the pool is short
if (company && company.creditPoolBalance >= row.cls.creditCost) { …deduct… }

// personal — no affordability check; clamps to zero
if (ms && !isUnlimited(ms.creditsRemaining)) { …deduct with Math.max(0, …)… }
```

These two files look like copy-paste but **behave differently**. Recorded in
[`ARCHITECTURE.md`](./ARCHITECTURE.md) §6, D-3, as duplication that must not be naively merged.

## `corporateBookings.markAttended` · staff · mutation
Same status rule and message as the personal version. **But the check-in row is written as:**

```ts
await ctx.db.insert(checkins).values({ userId: booking.userId, bookingId: null });
```

`bookingId` is `null` and `source` is omitted, defaulting to `front_desk` even from the kiosk.
Such rows can never be counted by `checkinCountFor` ([BUG-20](./BUGS.md)).

## `corporateBookings.rosterFor` · staff · query
Same as the personal roster plus `companyName`. A staff member viewing a class must call **both**
roster procedures to see everyone.

---

# 9. Payments — `payments`

## `payments.mine` · protected · query · **NO UI**
`{ id, amountCents, method, status, reference, createdAt, planName }[]`, newest first.
`planName` via left joins through `memberships`, so it is `null` for unlinked payments.

## `payments.all` · admin · query
**Input** `{ limit: number = 100 }` · Adds `memberName`, `memberEmail`; newest first.
Inner join to `users`, so a payment with a missing user would vanish.

## `payments.markPaid` · admin · mutation · **NO UI**
**Input** `{ id }` → sets `status = "paid"`.

**Errors** · `NOT_FOUND` · *"Payment not found."* · already refunded → `BAD_REQUEST` ·
*"Refunded payments cannot be marked paid."*

Any other status may be marked paid, including one that is already `paid`. The linked
membership is not reactivated.

## `payments.refund` · admin · mutation · **NO UI**
**Input** `{ id }` → sets `status = "refunded"`, then sets the linked membership (if any) to
`cancelled`.

**Errors** · `NOT_FOUND` · *"Payment not found."* · not currently `paid` → `BAD_REQUEST` ·
*"Only paid payments can be refunded."*

**Rules worth preserving**
- Spent credits are **not** restored; future bookings are **not** cancelled; nobody is notified
  ([BUG-23](./BUGS.md)).
- Because the membership becomes `cancelled`, the member can no longer book — while
  `members.profile` continues to display that membership and its credits
  ([BUG-25](./BUGS.md)).
- The brief names this explicitly: *"an admin who could refund a payment can still refund it."*
  Today that capability exists **only over the API** — there is no button anywhere.

---

# 10. Admin reporting — `admin`

All nine are `adminProcedure` and read-only.

## `admin.stats` · query
`{ totalMembers, activeMemberships, upcomingClasses, revenueCents, totalCheckins, pendingPayments }`

- `totalMembers` — users with role `member` (ignores `active`).
- `activeMemberships` — status `active` **and** `endDate >= today`.
- `upcomingClasses` — `startsAt >= now` and not cancelled.
- `revenueCents` — sum of `amount_cents` where status `paid`. Inflated by duplicate
  subscriptions ([BUG-04](./BUGS.md)); excludes all corporate income
  ([BUG-22](./BUGS.md)).
- `totalCheckins` — every row in `checkins`, all time.
- `pendingPayments` — count with status `pending`.

## `admin.classUtilisation` · query
**Input** `{ limit: number = 10 }` · **Output** `{ id, name, startsAt, capacity, booked, utilisation }[]`

**This procedure is broken and its output must be preserved as-is.**

- `booked` is produced by an **uncorrelated** subquery and returns the same constant for every
  class — `1` against the seeded data ([BUG-37](./BUGS.md)). `utilisation` is derived from it
  and is equally wrong.
- No `orderBy` accompanies the `limit`, so the rows are arbitrary and include past and
  already-finished classes ([BUG-26](./BUGS.md)).

The cause is that this query has **no join**, so Drizzle emits unqualified column names inside
the subquery. **Adding a join here would silently change the output.**

## `admin.revenueByMonth` · query
`{ month: "YYYY-MM", totalCents }[]` grouped by `strftime('%Y-%m', created_at)`, status `paid`,
newest month first. Months with no revenue are absent rather than zero.

## `admin.revenueByMethod` · query
`{ method, totalCents, count }[]`, status `paid`, ordered by total descending. Methods with no
paid payments are absent — which is why the Reports page's "Payment Methods" tile counts rows
rather than the four possible methods.

## `admin.expiringMemberships` · query
`{ memberId, memberName, memberEmail, planName, expiresAt }[]` where status is `active` and
`endDate` falls between today and today + 14 days, soonest first. Returns one row per
membership, so a member with duplicates appears repeatedly.

## `admin.refundCount` · query
`{ count }` — payments with status `refunded`.

## `admin.checkinsPerDay` · query
`{ date, count }[]` for the last 14 days, grouped by `date(checked_in_at)`, newest first.
Days with no check-ins are absent. Because seeded check-ins all share one
`CURRENT_TIMESTAMP`, real data collapses to a single day.

## `admin.topTrainers` · query
`{ trainerId, trainerName, classCount, attendedCount }[]`, top 10.

Counts bookings with status `attended` on classes starting within the last 14 days, grouped by
trainer. `classCount` is `count(distinct bookings.classId)` — **distinct classes that had at
least one attendee**, not classes taught. The Attendance page labels it "classes taught", which
overstates nothing but means something narrower than it says. Inner join on `trainerId`, so
unassigned classes are excluded.

## `admin.noShowList` · query
Bookings with status `no_show` on classes in the last 14 days, newest first, with member and
class detail.

**Edge case** · `trainerName` is resolved by a **second query** into a `Map`, then attached —
work the existing join already makes available. `no_show` is never set by any procedure; it
exists only in seed data.

---

# 11. Companies — `adminCompanies`

All seven are `adminProcedure`.

## `adminCompanies.list` · query
`{ id, name, contactEmail, creditPoolBalance, active, createdAt }[]`, newest first.

## `adminCompanies.getById` · query
**Input** `{ id }` · **Output** the company plus `members[]`
(`{ id, companyMemberId, name, email, phone }`, by name) and `recentBookings[]` (latest 20
corporate bookings with class and member detail).

**Errors** · `NOT_FOUND` · *"Company not found."*
`recentBookings` is always empty in practice, because nothing can create a corporate booking
([BUG-21](./BUGS.md)).

## `adminCompanies.create` · mutation
**Input** `{ name (min 1), contactEmail (email), creditPoolBalance (int) = 0 }` · `active` forced
to `true`. Duplicate names are allowed. A negative opening balance is allowed — `int` without
`.nonnegative()`.

## `adminCompanies.updateActive` · mutation
**Input** `{ id, active }` · `NOT_FOUND` · *"Company not found."*
Deactivating blocks new corporate bookings but does not touch existing ones or the balance.

## `adminCompanies.topUp` · mutation
**Input** `{ id, amount (int, positive) }` → adds to the balance.
`NOT_FOUND` · *"Company not found."*

**No payment record is created** — the `payments` table has no `companyId`, so corporate income
is structurally invisible to every revenue report ([BUG-22](./BUGS.md)).

## `adminCompanies.linkMember` · mutation
**Input** `{ companyId, userId }`

| Condition | Code | Message |
|---|---|---|
| company missing | `NOT_FOUND` | *"Company not found."* |
| user missing | `NOT_FOUND` | *"User not found."* |
| user is not a `member` | `BAD_REQUEST` | *"Only members can be linked to companies."* |
| already linked | `CONFLICT` | *"This member is already linked to this company."* |

A member may be linked to **several** companies; only the pair is unique, and the uniqueness is
enforced in application code rather than by the schema ([BUG-33](./BUGS.md)).

## `adminCompanies.unlinkMember` · mutation
**Input** `{ companyMemberId }` → deletes the link. `NOT_FOUND` · *"Company member link not
found."* Past corporate bookings are unaffected; spent credits are not returned.

---

# 12. Notifications — `notifications`

## `notifications.unreadCount` · protected · query
Returns a **plain number** (not an object) — count of your unread notifications.

**Edge case** · when the value is `0`, the navbar's `{unreadCount && …}` renders the number
zero, so a literal `0` appears beside the bell ([BUG-36](./BUGS.md) — confirmed in browser).

## `notifications.list` · protected · query
**Input** `{ limit: number = 50 }` · Your notifications, newest first, all columns.

## `notifications.markAllAsRead` · protected · mutation
Sets `read = true` on all your unread notifications. Returns `{ ok: true }`. No-op when there
are none.

## `notifications.broadcast` · admin · mutation
**Input** `{ title: string, message: string }` · **Output** `{ ok: true, count }`

Inserts one `announcement` notification per user with role `member`, in a single statement.

**Rules worth preserving**
- The variable is named `activeMembers` but the query filters on **role only** — deactivated
  members receive announcements ([BUG-27](./BUGS.md)).
- `title` and `message` have no length constraints and empty strings pass Zod; the UI blocks
  blanks client-side, the API does not.
- Trainers and admins never receive announcements.
- The only notification type ever created at runtime. `waitlist_promotion`, `class_cancelled`
  and `membership_expiring` exist in the schema and appear only in seed data.

---

# 13. Trainers — `trainers`

**None of these use `staffProcedure`.** `upcomingClasses` and `availability` (no input) use the
dedicated `trainerProcedure` gate directly. `setAvailability` and `removeAvailability` (both take
input) use the same underlying check — `trainerOnly`, extracted from `trainerProcedure` — but
apply it via `.input(schema).use(trainerOnly)` rather than starting from `trainerProcedure`
itself. `checkAvailability` still checks `ctx.user.role` by hand, because its rule (`trainer`
**or** `admin`) doesn't fit `trainerProcedure` or `staffProcedure` exactly. Before the refactor all
five did their own hand-written check — four identical copies of the same three lines.

**This split mechanism is not cosmetic.** tRPC composes `.input()` and `.use()` positionally, so
which runs first depends on call order. Applying `trainerProcedure` uniformly (gate before
`.input()`) is what Module 5 originally did — and it silently changed behaviour for the two
mutations: a signed-in member sending an out-of-range `dayOfWeek` went from `BAD_REQUEST`
(original app) to `FORBIDDEN`. That was reverted to restore the original `BAD_REQUEST`-first
ordering, which is why these two procedures apply the check after `.input()` instead of using
`trainerProcedure` directly. Rejection messages and who's ultimately allowed are unchanged either
way; **which error a caller sees for bad input while unauthorized is not** — see
[BUG-43](./BUGS.md#bug-43--the-trainer-procedures-check-permission-after-parsing-input-unlike-the-rest-of-the-app)
for the full account, including why this ordering is now inconsistent with the other 61 gated
procedures in the app on purpose. See also [`REFACTOR.md`](./REFACTOR.md), Module 5.

## `trainers.upcomingClasses` · trainer · query
Your future, non-cancelled classes, soonest first.
`FORBIDDEN` · *"Only trainers can access this."*

## `trainers.availability` · trainer · query
Your `trainer_availability` rows, ordered by `dayOfWeek`. Same rejection message.

## `trainers.setAvailability` · trainer · mutation
**Input** `{ dayOfWeek (int 0–6), startTime (string), endTime (string) }`

Upsert by `(trainerId, dayOfWeek)`: updates if a row exists, otherwise inserts.

**Edge cases**
- `startTime`/`endTime` are unvalidated strings — no `HH:MM` format check, and **no check that
  end is after start**.
- One window per day; a split shift cannot be expressed.
- Uniqueness is enforced only by this select-then-write, not by the schema.

## `trainers.removeAvailability` · trainer · mutation
**Input** `{ dayOfWeek (int 0–6) }` · **Output** `{ success: true }`

Note the shape: `{ success: true }`, whereas nearly every other mutation returns `{ ok: true }`.
Returns success even when no row existed.

## `trainers.checkAvailability` · protected + manual role check · query · **NO UI**
**Input** `{ trainerId, startsAt, durationMin }`
**Output** `{ available: true }` or `{ available: false, reason: string }`

Role check here is `trainer` **or** `admin` → `FORBIDDEN` · *"Staff only."*

Reasons: *"No availability set for this day"*, *"Outside availability hours"*, *"Trainer already
has a class at this time"*.

**Edge cases**
- Uses **UTC** day-of-week and hours (`getUTCDay`, `getUTCHours`) against availability times
  that read as local wall-clock.
- Loads **every** non-cancelled class for the trainer and loops in JavaScript.
- Never called — `classes.create` performs no availability check.

---

# 14. Client behaviour

Facts about the browser layer that no server test can capture.

## Rendering model

18 files are `"use client"` — 14 of the 15 pages (the home page is a server component with no
data to fetch), `providers.tsx`, `NavBar.tsx`, `reschedule-modal.tsx`, and `src/lib/trpc.ts`.
**The App Router's server rendering is not used anywhere else.** Every other page mounts empty,
then fetches. (This document originally miscounted this as 17 — a pre-existing inaccuracy caught
during a later audit, not something the refactor changed.) After the refactor split the company
detail page into 4 client components (Module 9), the total is 22 — see
[`REFACTOR.md`](./REFACTOR.md).

## Data freshness

`src/app/providers.tsx` sets `staleTime: 5000, retry: 1`. After a mutation, pages call
`utils.<procedure>.invalidate()` to force a refetch. `NavBar` additionally polls
`notifications.unreadCount` every 30 seconds.

## Access control in the UI

Inconsistent, and independent of the server gates:

| Page | Client-side guard |
|---|---|
| `/kiosk` | yes — renders "Access denied. Staff only." |
| `/trainer/schedule` | yes — "Access denied. Trainers only." |
| `/admin/attendance` | yes — "Access denied. Admins only." |
| `/admin`, `/admin/reports` | no — renders the server error message instead |
| `/admin/announcements`, `/admin/companies`, `/admin/companies/[id]` | **none at all** |

The unguarded pages still render their layout and forms for anyone who visits; only the data
calls fail. Server gates remain authoritative, so this is a presentation inconsistency rather
than a hole.

**There is no `middleware.ts`** — no route protection at the framework level.

## Known client defects

| | |
|---|---|
| `/schedule` and the reschedule modal | infinite fetch loop, page never loads ([BUG-01](./BUGS.md)) |
| 7 admin input fields | near-white text on white, 1.23:1 contrast ([BUG-02](./BUGS.md)) |
| navbar | wraps to two lines for trainers and admins ([BUG-38](./BUGS.md)) |
| `btn-sm`, `btn-outline`, `btn-danger` | referenced but undefined; destructive buttons look neutral ([BUG-35](./BUGS.md)) |
| notification badge | renders a literal `0` ([BUG-36](./BUGS.md)) |

## Money and dates on screen

`src/lib/format.ts` renders all money as **INR** with `en-IN` and no decimals, and all dates
with `en-IN` in the **viewer's local timezone**. Class times are stored in UTC, so a 06:00 UTC
class displays as 11:30 am in IST.

---

# 15. Procedure index

65 procedures. **`NO UI`** marks those with no caller anywhere in the application.

| Router | Procedure | Access | Kind | UI |
|---|---|---|---|---|
| auth | me | public | query | ✓ |
| auth | login | public | mutation | ✓ |
| auth | register | public | mutation | **NO UI** |
| auth | logout | protected | mutation | ✓ |
| members | profile | protected | query | ✓ |
| members | updateProfile | protected | mutation | **NO UI** |
| members | search | staff | query | ✓ |
| members | byId | staff | query | ✓ |
| members | setActive | admin | mutation | **NO UI** |
| members | setRole | admin | mutation | **NO UI** |
| members | lookupByEmailOrPhone | staff | query | ✓ |
| plans | list | public | query | ✓ |
| plans | subscribe | protected | mutation | ✓ |
| plans | create | admin | mutation | **NO UI** |
| plans | setActive | admin | mutation | **NO UI** |
| classes | list | public | query | ✓ |
| classes | byId | public | query | **NO UI** |
| classes | create | staff | mutation | **NO UI** |
| classes | update | staff | mutation | **NO UI** |
| classes | cancel | admin | mutation | **NO UI** |
| bookings | mine | protected | query | ✓ |
| bookings | book | protected | mutation | ✓ |
| bookings | cancel | protected | mutation | ✓ |
| bookings | markAttended | staff | mutation | ✓ |
| bookings | rosterFor | staff | query | ✓ |
| bookings | upcomingForMember | staff | query | ✓ |
| bookings | checkinCountFor | staff | query | ✓ |
| bookings | waitlisted | protected | query | ✓ |
| reschedules | reschedule | protected | mutation | ✓ |
| reschedules | history | protected | query | ✓ |
| reschedules | validateReschedule | protected | query | **NO UI** |
| corporateBookings | mine | protected | query | **NO UI** |
| corporateBookings | book | protected | mutation | **NO UI** |
| corporateBookings | cancel | protected | mutation | **NO UI** |
| corporateBookings | markAttended | staff | mutation | **NO UI** |
| corporateBookings | rosterFor | staff | query | **NO UI** |
| payments | mine | protected | query | **NO UI** |
| payments | all | admin | query | ✓ |
| payments | markPaid | admin | mutation | **NO UI** |
| payments | refund | admin | mutation | **NO UI** |
| admin | stats | admin | query | ✓ |
| admin | classUtilisation | admin | query | ✓ |
| admin | revenueByMonth | admin | query | ✓ |
| admin | revenueByMethod | admin | query | ✓ |
| admin | expiringMemberships | admin | query | ✓ |
| admin | refundCount | admin | query | ✓ |
| admin | checkinsPerDay | admin | query | ✓ |
| admin | topTrainers | admin | query | ✓ |
| admin | noShowList | admin | query | ✓ |
| adminCompanies | list | admin | query | ✓ |
| adminCompanies | getById | admin | query | ✓ |
| adminCompanies | create | admin | mutation | ✓ |
| adminCompanies | updateActive | admin | mutation | ✓ |
| adminCompanies | topUp | admin | mutation | ✓ |
| adminCompanies | linkMember | admin | mutation | ✓ |
| adminCompanies | unlinkMember | admin | mutation | ✓ |
| notifications | unreadCount | protected | query | ✓ |
| notifications | list | protected | query | ✓ |
| notifications | markAllAsRead | protected | mutation | ✓ |
| notifications | broadcast | admin | mutation | ✓ |
| trainers | upcomingClasses | trainer | query | ✓ |
| trainers | availability | trainer | query | ✓ |
| trainers | setAvailability | trainer | mutation | ✓ |
| trainers | removeAvailability | trainer | mutation | ✓ |
| trainers | checkAvailability | protected* | query | **NO UI** |

`*` role enforced by a hand-written check inside the function body, not by a procedure gate.

**Totals** · 65 procedures · 45 with UI · **20 with no UI** · 12 namespaces (split across 18
router files plus the `_app.ts` assembly point after the refactor — see
[`REFACTOR.md`](./REFACTOR.md); the tRPC contract these namespaces expose is unchanged).

---

# 16. What the refactor must not change

The short list, for reviewing any diff:

1. **Access level of every procedure.** The gate is the authorisation rule.
2. **Every error message string**, exactly — pages render them verbatim.
3. **The order of validation gates**, which decides which error appears first.
4. **Zod defaults** — `includePast: false`, `hoursAhead: 2`, `limit: 50/100/10`, `method: "card"`.
5. **Return shapes**, including `{ ok: true }` versus `{ success: true }`, and
   `unreadCount` returning a bare number.
6. **The 999 unlimited convention** in all five places it appears.
7. **The three separate time windows** — 12h, 4h, 24h.
8. **Which status values each count includes.** `'booked'` only, versus
   `'booked','attended'`, is load-bearing.
9. **Whether a query has a join.** It determines whether Drizzle qualifies column names inside
   correlated subqueries, and therefore whether `classUtilisation` stays broken and
   `classes.list` stays correct ([BUG-37](./BUGS.md)).
10. **All 38 documented defects.** They are behaviour until deliberately fixed.
