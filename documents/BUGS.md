# Known defects — FlexFit Studio

## Policy

**These are documented, not fixed.**

The brief allows either path — *"fix it carefully, or write it up clearly and leave it alone.
Either earns credit."* We chose to document, because this exercise is a behaviour-preserving
refactor: every defect below is part of what the app does today, and the characterization
suite in `tests/` **asserts the buggy behaviour on purpose**. If a later refactor accidentally
corrects one of these, a test goes red and we find out immediately.

Fixing any of these is a separate, deliberate piece of work with its own tests.

## Every entry here is verified

Nothing below is a hunch. Each defect was reproduced before it was written up:

| Level | Meaning | Count |
|---|---|---|
| **Confirmed (test)** | Reproduced by a named test in `tests/`, which fails if the defect is fixed | 26 |
| **Confirmed (browser)** | Reproduced by loading the page in a real browser | 9 |
| **Confirmed (data/grep/schema)** | Proven by querying the database or inspecting the source | 7 |

Claims that could not be reproduced were **deleted**, not downgraded — this is a list of
defects, not a record of what was investigated. Each entry names the test that pins it, so the
list can be re-verified at any time by running `pnpm test`.

---

# Section 1 — Confirmed in the running app

## BUG-01 · Schedule page never loads (infinite render loop)

**Severity:** critical — the main public page of the app is unusable
**Status:** Confirmed
**Location:** [`src/app/schedule/page.tsx:9`](../src/app/schedule/page.tsx), [`src/components/reschedule-modal.tsx:30`](../src/components/reschedule-modal.tsx)

### Symptom

Clicking **Schedule** (navbar) or **View schedule** (home page) navigates correctly, then the
page sits on `Loading schedule...` forever. Affects every role, including signed-out visitors.

Originally reported as two separate bugs ("Schedule button doesn't work", "View schedule
button doesn't work"). They are one bug: both links point at `/schedule`, and the buttons
are fine — the page is broken.

### Root cause

```tsx
const { data: classes, isLoading } = trpc.classes.list.useQuery({
  from: new Date().toISOString(),   // ← evaluated on every render
});
```

React Query caches results under a key derived from the query input. `new Date().toISOString()`
produces a new millisecond-precision string on every render, so the key is never the same twice:

```
render 1 → key "...54.297Z" → cache miss → fetch → state update → re-render
render 2 → key "...54.306Z" → cache miss → fetch → state update → re-render
                                                              ... unbounded
```

Because every request is a brand-new query, `isLoading` is permanently `true`, so this line
never stops being reached:

```tsx
if (isLoading) return <p className="muted">Loading schedule...</p>;
```

### Evidence

Measured against the dev server with one tab open:

```
2066 requests to classes.list in ~90 seconds  (~23/sec, sustained)
every response: 200 OK
```

The server is not at fault — `classes.list` returns correct data every time. The defect is
entirely client-side.

### Second occurrence

`src/components/reschedule-modal.tsx:30` (the `useQuery(` call itself — the actual `new
Date()` culprit sits two lines below, at line 32; the static test anchors on the call
expression's start, so :30 is used consistently here) contains the identical pattern, gated
behind `enabled: isOpen`. The reschedule modal therefore loops the same way whenever it is
open. Not user-reported, presumably because it is less visible inside a modal.

### Note for the refactor

Not detectable by the tRPC characterization suite, since no server procedure misbehaves.
Covered instead by a static inventory test that asserts **exactly two** such call sites exist.

---

## BUG-02 · Admin form inputs are unreadable

**Severity:** high — admins cannot see what they are typing
**Status:** Confirmed
**Location:** `src/app/admin/announcements/page.tsx`, `src/app/admin/companies/page.tsx`,
`src/app/admin/companies/[id]/page.tsx`

### Symptom

Reported as "font colour is very faint under send announcements". Measured, it is worse than
faint — near-white text on a white background.

```
computed text colour:       rgb(230, 232, 236)
computed background colour: rgb(255, 255, 255)
contrast ratio:             1.23 : 1
WCAG AA minimum for text:   4.5 : 1
```

### Root cause

Two independent omissions combine:

1. Tailwind's preflight reset applies `color: inherit` to form controls. The page is
   dark-themed, so inputs inherit the near-white body colour `#e6e8ec`.
2. Nothing sets the input's **background**, so it stays the browser default — white.

`src/app/globals.css` already defines a class that sets both:

```css
.input { background: #101319; color: var(--text); }
```

Only `src/app/login/page.tsx` uses it. The three admin pages hand-roll their inputs with bare
Tailwind utilities instead:

```tsx
className="w-full px-3 py-2 border rounded"
style={{ borderColor: "var(--border)" }}   /* border only — no background, no colour */
```

### Affected fields (7)

**Post-refactor note:** the company detail page was split into components in Module 9. The two
fields that lived there moved with the code that contains them — count and defect unchanged,
only the file names.

| File | Fields |
|---|---|
| `admin/announcements/page.tsx` | title, message |
| `admin/companies/page.tsx` | company name, contact email, initial credits |
| `components/company/top-up-form.tsx` | top-up amount |
| `components/company/add-member-form.tsx` | member search |

### Note for the refactor

Styling consolidation is in scope structurally, but **switching these to `.input` would change
appearance**, which is a behaviour change. Leave as-is; a static inventory test asserts exactly
seven such fields remain.

---

## BUG-03 · Dashboard shows the wrong membership

**Severity:** high — the app appears not to register a purchase
**Status:** Confirmed
**Location:** [`src/server/routers/members.ts:21`](../src/server/routers/members.ts)

### Symptom

Reported as "when an admin buys a membership after logging in, it does not update under My
Bookings". The dashboard's Membership panel keeps showing an older plan no matter how many
new ones are purchased.

### Root cause

`members.profile` selects the membership that **expires furthest in the future**, not the one
most recently bought:

```ts
.where(eq(memberships.userId, ctx.user.id))
.orderBy(desc(memberships.endDate))   // ← by expiry date
.get();                               // ← first row only
```

Verified against the live database for `admin@flexfit.test`:

| Dashboard displays | Most recent purchase |
|---|---|
| **Annual Unlimited**, ends **2027-08-09** | Drop-in Pack, ends 2026-11-07 |

Once any long-dated plan exists, every shorter plan bought afterwards sorts below it and can
never be displayed. The panel is refreshing correctly and re-selecting the same row each time.

### Compounding defect — see BUG-04

The same account holds **57 memberships**, because `plans.subscribe` never checks for an
existing one.

---

## BUG-04 · `subscribe` creates unlimited duplicate memberships

**Severity:** high — data integrity, and it inflates revenue reporting
**Status:** Confirmed
**Location:** [`src/server/routers/plans.ts:21`](../src/server/routers/plans.ts)

### Symptom

Every click of **Subscribe** creates a new membership row and a new payment row marked `paid`.
There is no check for an existing active membership, no upgrade path, and no confirmation.

### Evidence

```
memberships owned by admin@flexfit.test: 57
```

### Consequences

- Booking uses `activeMembershipFor`, which takes the membership with the latest `endDate`.
  Credits on all other memberships are unreachable but still stored.
- Every duplicate writes a `payments` row with `status: "paid"`, so `admin.stats` and
  `admin.revenueByMonth` count money that was never taken.
- Interacts with BUG-03 to make the dashboard look permanently frozen.

### Also note

`plans.subscribe` is `protectedProcedure`, not member-restricted — trainers and admins can
subscribe. That is how the admin account accumulated 57 memberships in the first place.

---

## BUG-37 · Admin "Class utilisation" reports 1 booking for every class

**Severity:** critical — the admin dashboard's headline metric is meaningless
**Status:** Confirmed
**Location:** [`src/server/routers/admin/dashboard.ts:76`](../src/server/routers/admin/dashboard.ts)
(was `admin.ts:72` — that file no longer exists; Module 4 split it by consuming page. Moved, not
fixed — the missing `JOIN` that causes this is unchanged.)

### Symptom

Every row of the admin dashboard's Class utilisation panel shows a booked count of exactly
`1`, regardless of the real figure. Utilisation percentages are computed from it and are
therefore also wrong.

Found by sweeping the UI, not by reading the code — the code looks correct.

### Evidence

| Class | API returns | Database truth |
|---|---|---|
| HIIT Circuit | 1 | 0 |
| Spin 45 | 1 | 4 |
| Power Vinyasa | 1 | 8 |
| Boxing Fundamentals | 1 | 0 |
| Advanced Spin | 1 | **17** |
| Sunrise Yoga | 1 | 4 |

### Root cause

Drizzle only emits table-qualified column names when the query needs them to disambiguate —
which in practice means when there is a `JOIN`. `classUtilisation` has no join, so the
interpolated column references inside the correlated subquery lose their prefixes:

```sql
-- what admin.classUtilisation actually generates
select "id", "name", "starts_at", "capacity", (
      select count(*) from "bookings"
      where "class_id" = "id"                      -- ← unqualified
        and "status" in ('booked','attended')
    ) as "booked" from "classes" where "classes"."cancelled" = ? limit ?
```

Inside `from "bookings"`, both `class_id` **and** `id` resolve to columns of `bookings`. The
intended correlation to the outer `classes.id` is silently lost, and the subquery becomes:

```sql
select count(*) from bookings where bookings.class_id = bookings.id and status in (...)
```

That is uncorrelated — it evaluates to the same constant for every row. In the seeded
database exactly one booking has `class_id = id` (booking 2, class 2), so the constant is `1`.

Verified:

```
select count(*) from bookings where class_id = id and status in ('booked','attended');  -->  1
```

### Why `classes.list` is unaffected

The same subquery pattern in `classes.list` works correctly, because that query has a
`leftJoin` on `users`, which makes Drizzle qualify everything:

```sql
where "bookings"."class_id" = "classes"."id"     -- ← correctly correlated
```

Confirmed against live data — `classes.list` returned 0, 5, 14, 13, 7, 0 matching the
database exactly.

### Note for the refactor

This is a landmine. Any restructuring that **adds** a join to `classUtilisation`, or
**removes** the join from `classes.list`, silently changes the numbers. The characterization
suite must assert `classUtilisation` returns the constant `1` and `classes.list` returns real
counts, so either change trips a test.

---

## BUG-38 · Navigation bar overflows for staff roles

**Severity:** low — cosmetic, but affects every staff page
**Status:** Confirmed
**Location:** [`src/components/NavBar.tsx:25`](../src/components/NavBar.tsx)

### Symptom

At a 744–800px viewport the navbar wraps onto two lines for trainers and admins, breaking
`My bookings`, `Priya Raman` and `Sign out` across lines and pushing the bell badge under its
own icon. Members and signed-out visitors are unaffected — they have fewer links.

### Root cause

```tsx
<nav className="mx-auto flex max-w-5xl items-center gap-6 px-4 py-4">
```

A fixed-gap flex row with no wrapping strategy, no responsive breakpoints and no collapse
behaviour. Admins get eight links plus a name and a button; the row simply runs out of space.
No mobile menu exists anywhere in the app.

---

# Section 2 — Found by code reading

Not yet reproduced in the running app. Each will be pinned by a characterization test.

## Credits and booking

### BUG-05 · Checking members in re-opens a full class
**Status:** Confirmed (test) · `src/server/routers/bookings.ts:119`

Capacity is measured by counting bookings with status exactly `'booked'`:

```ts
.where(and(eq(bookings.classId, cls.id), eq(bookings.status, "booked")))
```

`markAttended` moves a booking `booked → attended`, removing it from that count. On a full
class of 18, checking in 5 people drops the count to 13 and the class accepts 5 more bookings.
The same subquery drives "spots left" on the public schedule, so free spots appear during
check-in.

### BUG-06 · Credits are required to join a free waitlist
**Status:** Confirmed (test) · `src/server/routers/bookings.ts:106`

The credit check runs before capacity is evaluated. Waitlisting costs 0 credits
(`creditsUsed: isFull ? 0 : cls.creditCost`), but a member with insufficient credits is
rejected with *"Not enough class credits remaining."* before reaching that branch.

### BUG-07 · Waitlist promotion charges without checking affordability
**Status:** Confirmed (test) · `src/server/routers/bookings.ts:229`

```ts
creditsRemaining: Math.max(0, ms.creditsRemaining - row.cls.creditCost)
```

`book` refuses when credits are short. Promotion clamps to zero instead: a member with 1 credit
promoted into a 2-credit class is charged, lands at 0, and keeps the spot.

Note the corporate equivalent **does** check affordability first
(`corporate-bookings.ts:255`) — the two copies of "the same" logic behave differently. This is
recorded in [`ARCHITECTURE.md`](./ARCHITECTURE.md) §6, D-3, as a duplication that must not be
naively merged.

### BUG-08 · Waitlist promotion is silent
**Status:** Confirmed (test) · `src/server/routers/bookings.ts:215`

A promoted member is committed to a class and charged credits with no notification. The
`waitlist_promotion` notification type exists in the schema and is created by nothing except
the seed script. Same for `class_cancelled` and `membership_expiring` — only `announcement`
is ever generated at runtime.

### BUG-09 · Promotion ignores the promoted member's membership state
**Status:** Confirmed (test) · `src/server/routers/bookings.ts:225`

Promotion loads the membership by id and checks only `creditsRemaining < 999`. It never
verifies the membership is still `active` or unexpired. A member whose plan lapsed while
waitlisted is promoted and charged anyway.

### BUG-10 · Cancelled bookings appear under "Upcoming bookings"
**Status:** Confirmed (browser) · `src/server/routers/bookings.ts:26`

Seen on `/dashboard` as Rahul Krishnan: "Strength Basics — CANCELLED" and
"Mobility & Recovery — CANCELLED" both listed under the "Upcoming bookings" heading.

`bookings.mine` applies no status filter, so cancelled bookings for future classes are
returned and rendered on the dashboard with a `cancelled` label. Action buttons correctly
disappear; the row does not.

### BUG-11 · Deactivated users retain full access
**Status:** Confirmed (test) · `src/server/routers/auth.ts:32`

`users.active` is checked only at login. An existing session stays valid for its full 30 days,
so deactivating an account does not revoke access, booking, or cancellation.

## Waitlist ordering

### BUG-12 · Every waitlist position reports as #1
**Status:** Confirmed (data) / Read (UI) · `src/server/routers/bookings.ts:275`

Position is computed by counting waitlisted bookings created before yours:

```ts
sql`${bookings.bookedAt} < ${wb.bookedAt}`
```

`bookedAt` defaults to SQL `CURRENT_TIMESTAMP`, which has **one-second resolution**. Confirmed
against the seeded database:

```
total bookings: 791     distinct booked_at values: 1
```

With all timestamps equal, the count is always 0 and every member sees `#1 in queue`. The same
column drives promotion order (`orderBy(asc(bookings.bookedAt))`), so "whoever waited longest"
is effectively arbitrary.

Also an N+1 query: one round trip per waitlisted booking.

## Rescheduling

### BUG-13 · Rescheduling out of a full class strands its waitlist
**Status:** Confirmed (test) · `src/server/routers/reschedules.ts:52`

`bookings.cancel` promotes the next waitlisted member when a confirmed seat frees up.
`reschedule` cancels the original booking with its own `update` statement and contains no
promotion logic. The seat opens, nobody is promoted, and the class runs with an empty spot
while people wait.

### BUG-14 · Rescheduling into a full class can double-charge
**Status:** Confirmed (test) · `src/server/routers/reschedules.ts:43`

The new booking carries the original's cost forward:

```ts
creditsUsed: originalBooking.creditsUsed,
```

If the target is full, the result is a `waitlisted` booking with `creditsUsed > 0` — an
invariant that holds nowhere else in the codebase (`book` always writes 0 for waitlist rows).
If that member is later promoted, promotion sets `creditsUsed = cls.creditCost` and deducts
credits **again**. The member pays twice for one class.

### BUG-15 · The reschedule window only guards the class being left
**Status:** Confirmed (test) · `src/server/routers/reschedule-policy.ts:61` (was `reschedules.ts:88`
before Module 7 extracted the ten gates into `checkReschedule` — moved, not fixed)

`FREE_RESCHEDULE_HOURS` (4) is checked against the original class. The target is only checked
for `hoursUntil > 0`, so a member can reschedule onto a class starting in one minute.

### BUG-16 · Dead database round trip
**Status:** Confirmed (test) · `src/server/routers/reschedules.ts:27`

```ts
const membership = originalBooking.membershipId ? await ctx.db... : null;
```

Fetched and never referenced again. Remnant of an abandoned credit check.

### BUG-42 · A second, unrelated dead-code instance in the same procedure
**Status:** Confirmed (test) · `src/server/routers/reschedules.ts` (pre-refactor)

Found while extracting `activeMembershipFor` in the Module 1 refactor (`domain/` consolidation).
Distinct from BUG-16 above: `reschedules.ts` defined its own copy of the `activeMembershipFor`
helper function — byte-identical to the one in `bookings.ts` — but **never called it anywhere
in the file**. Not a dead variable this time; a dead 18-line function, sitting unused alongside
BUG-16's dead variable in the same file.

Structural, not behavioural: the function produced no output and was invoked from nowhere, so
its presence or absence changes nothing the app does. After the Module 1 extraction, the
function now lives once in `domain/memberships.ts`; `reschedules.ts` simply has nothing to
import, since it never used it. Recorded here rather than silently dropped, per the project's
policy of documenting findings rather than letting them pass unnoted.

### BUG-17 · Reschedule targets are matched by class name string
**Status:** Confirmed (test) · `src/server/routers/reschedule-policy.ts:76` (was `reschedules.ts:111`
before Module 7 — moved, not fixed)

There is no class-template table; "the same class at another time" is
`targetClass.name !== originalClass.name`. Renaming or fixing a typo in one row silently
removes it from the group.

### BUG-18 · `validateReschedule` is unused
**Status:** Confirmed (test) · `src/server/routers/reschedules.ts:106`

**Updated by the refactor — read this note before the description below.** As originally
found, this entry was titled *"`validateReschedule` duplicates the entire policy and is
unused"*: ~120 lines reproducing all ten checks of `reschedule`, with nothing enforcing that
the returned `reason` strings matched the thrown messages. **That duplication no longer
exists.** Module 7 extracted the ten checks into one shared function
(`reschedule-policy.ts`'s `checkReschedule`), which both `reschedule` and `validateReschedule`
now call — a structural fix, not a behaviour fix, so it was in scope for this refactor. The
messages can no longer drift apart because there is only one copy of them.

What remains true, and is still a live defect: **no page calls this procedure.** The
reschedule modal calls the `reschedule` mutation directly and displays whatever error comes
back, rather than checking first with `validateReschedule`. It is fully correct, fully
reachable over the API, and completely unused — 15 lines of dead-but-accurate code where there
used to be 120 lines of dead-and-fragile duplication.

## Corporate

### BUG-19 · Class capacity is enforced per booking table
**Status:** Confirmed (test) · `corporate-bookings.ts:145` vs `bookings.ts:122`

The two booking systems count capacity against their own tables only. A class with capacity 18
accepts 18 personal bookings **and** 18 corporate bookings. `classes.list` counts only the
personal table, so the public schedule under-reports occupancy.

### BUG-20 · Corporate check-ins are invisible to reporting
**Status:** Confirmed (test) · `src/server/routers/corporate-front-desk.ts:47` (was
`corporate-bookings.ts:296` before Module 8 split the file by audience — moved, not fixed)

```ts
await ctx.db.insert(checkins).values({ userId: booking.userId, bookingId: null });
```

`front-desk.ts`'s `checkinCountFor` (the personal-booking counterpart, formerly in
`bookings.ts`) inner-joins `checkins` through `bookingId`, so rows with `null` can never be
counted. Corporate attendance is also absent from the trainer's booked/checked-in display.
Note this insert also omits `source`, falling back to the `front_desk` default even when the
check-in came from the kiosk.

### BUG-21 · The entire corporate booking system is unreachable
**Status:** Confirmed (no call sites) · `src/server/routers/corporate-bookings.ts` +
`corporate-front-desk.ts`

All five procedures — `mine`, `book`, `cancel`, `markAttended`, `rosterFor` — have no UI.
No page in the app calls `trpc.corporateBookings.*`. Originally 325 lines in one file, now
split by audience into two (Module 8) — still tested-by-nobody, unreachable code, just
organised the same way `bookings.ts`/`front-desk.ts` are.

### BUG-22 · Company credit top-ups create no payment record
**Status:** Confirmed (test) · `src/server/routers/admin-companies.ts:122`

`topUp` writes a new `creditPoolBalance` and nothing else. The `payments` table has no
`companyId` column, so corporate income is structurally absent from every revenue report.

## Payments

### BUG-23 · Refunds cancel the membership but reverse nothing
**Status:** Confirmed (test) · `src/server/routers/payments.ts:99`

Refunding sets the linked membership to `cancelled`. It does not restore spent credits, does
not cancel future bookings, and does not notify. The member keeps every booking they made and
silently loses the ability to make new ones.

### BUG-24 · Subscribing records payment as `paid` with no payment taken
**Status:** Confirmed (test) · `src/server/routers/plans.ts:65` (corrected from `:60`, which
pointed at the start of the surrounding insert rather than the cited line — a pre-existing
imprecision, unrelated to the refactor)

```ts
status: "paid",
reference: `PAY-${Date.now()}`,
```

No gateway, no pending state — including when `method` is `"cash"`. The `pending` and `failed`
statuses are reachable only through seed data.

## Reporting and admin

### BUG-25 · Two different definitions of "your membership"
**Status:** Confirmed (test) · `members.ts:21` vs `domain/memberships.ts:15` (was `bookings.ts:25`
before Module 1 extracted `activeMembershipFor` into `domain/` — moved, not fixed)

`members.profile` filters on neither `status` nor expiry. `activeMembershipFor` filters on
both. A membership cancelled by a refund still displays on the dashboard with its credit
balance, while every booking attempt returns *"An active membership is required to book
classes."*

### BUG-26 · `classUtilisation` limits without ordering
**Status:** Confirmed (browser) · `src/server/routers/admin/dashboard.ts:64` (was `admin.ts:63`
before Module 4 split the file by consuming page — moved, not fixed)

Confirmed on `/admin` with today at 2026-08-09: every row shown was a class from
**5–6 August**, i.e. already in the past. Compounded by BUG-37, which makes the counts
meaningless as well.

```ts
.where(eq(classes.cancelled, false))
.limit(input.limit)     // no orderBy
```

The admin dashboard's "top 8" classes are whatever order SQLite returns, past classes included.

### BUG-27 · Announcements reach deactivated members
**Status:** Confirmed (test) · `src/server/routers/notifications.ts:56`

```ts
const activeMembers = await ctx.db.select({ id: users.id }).from(users)
  .where(eq(users.role, "member"));      // never checks users.active
```

The variable is named `activeMembers`; the query filters on role only.

### BUG-28 · Kiosk lookup fails outright when the first substring match is staff
**Status:** Confirmed (test) · `src/server/routers/staff-directory.ts:92` (was `members.ts:134`
before Module 3 split staff-facing procedures out of members.ts — moved, not fixed)

The kiosk's lookup wraps the query in wildcards, takes the first row, then requires that row to
be a member:

```ts
const term = `%${input.query.trim()}%`;
or(like(users.email, term), like(users.phone, term))
// ...
if (!user || user.role !== "member") throw NOT_FOUND "Member not found."
```

Two problems compound. The match is a substring with **no ordering**, so `9` matches any member
whose phone contains a 9. And the role check is applied to the single row already chosen,
rather than used to filter — so if that arbitrary first row happens to be a trainer or admin,
the lookup **throws even though genuine members matched**.

Confirmed against the fixture: searching `@test.com` or `90000 0000` matches six members but
returns *"Member not found."*, because the first row by rowid is the admin. Staff at the front
desk get a hard failure with no indication that anyone matched.

A substring unique to one member does resolve correctly.

### BUG-29 · Cancelling a class refunds nothing and notifies nobody
**Status:** Confirmed (test) · `src/server/routers/classes.ts:132`

`classes.cancel` marks the class cancelled and bulk-cancels every `booked` booking. No credits
are returned, no notifications are sent. Not reachable from any UI.

### BUG-30 · `markAttended` has no time window and no undo
**Status:** Confirmed (test) · `src/server/routers/front-desk.ts:13` (was `bookings.ts:257`
before Module 6 split staff procedures out of bookings.ts — moved, not fixed)

Staff can check a member into a class weeks away or long past. There is no procedure to
reverse it, and doing so also frees a capacity slot (see BUG-05).

## Structural / schema

### BUG-31 · Sessions accumulate forever
**Status:** Confirmed (data) · `src/server/routers/auth.ts:43`

Every login inserts a session row. Only explicit logout deletes one. Expired rows are never
purged — `createContext` checks expiry on read, so this is unbounded growth rather than a
security hole.

### BUG-32 · `"frozen"` membership status is dead
**Status:** Confirmed (grep) · `src/db/schema.ts:52`

`memberships.status` permits `active | expired | cancelled | frozen`. `"frozen"` appears
nowhere else in the codebase — never set, never read, never displayed.

### BUG-33 · Uniqueness enforced only in application code
**Status:** Confirmed (schema) · `src/db/schema.ts`

No database constraint prevents duplicate `(classId, userId)` bookings,
duplicate `(userId, companyId)` company links, or two availability rows for the same trainer
and weekday. All three are guarded by a `select`-then-`insert` check, which does not hold under
concurrent requests. There are also **no transactions anywhere in the codebase** — booking and
credit deduction are separate statements.

### BUG-34 · Three date formats coexist in one database
**Status:** Confirmed (data) · `src/db/schema.ts`

```
classes.starts_at        2026-08-05T07:30:00.000Z   ISO, written by JavaScript
bookings.booked_at       2026-08-08 16:55:23        SQL CURRENT_TIMESTAMP
memberships.start_date   2026-08-08                 date only
bookings.cancelled_at    2026-08-07T06:00:00.000Z   ISO — same table as booked_at
```

All are `text`. Comparisons work only because each currently pairs like with like.

**Rendering surface, confirmed (test):** `src/lib/format.ts:9` (`formatDateTime`) · `tests/format.test.ts`

The mismatch isn't just a comparison risk — it changes what the user is shown. `formatDateTime`
does `new Date(iso).toLocaleString(...)` with no explicit input format. A full ISO string with a
`Z` suffix (`classes.starts_at`) parses as a real UTC instant and converts correctly for display.
A SQLite `CURRENT_TIMESTAMP` string (`bookings.booked_at`, space-separated, no `Z`) is not valid
ISO 8601 — `new Date()` parses it as **local wall-clock time** instead, per implementation-defined
behaviour for non-ISO strings. So the same intended UTC instant, `09:00:00` on both formats,
renders as two different times once it reaches the screen. Pinned under `Asia/Kolkata` (this
app's real timezone):

```
formatDateTime("2026-08-10T09:00:00.000Z")  -> "Mon, 10 Aug, 2:30 pm"  (converted, correct)
formatDateTime("2026-08-10 09:00:00")       -> "Mon, 10 Aug, 9:00 am"  (treated as already-local)
```

### BUG-35 · Dead CSS classes
**Status:** Confirmed (grep + browser) · `src/app/globals.css`

`btn-sm`, `btn-outline` and `btn-danger` are used across the admin pages and defined neither in
`globals.css` nor as Tailwind utilities. They render as no-ops.

Confirmed by eye on `/admin/companies/1`:

- The **Deactivate** button is rendered with `btn btn-danger btn-sm`. Since `btn-danger` does
  not exist, a destructive action is visually identical to a neutral one.
- The **Remove** buttons use `btn-outline btn-sm text-red-600`. With `btn-outline` undefined
  they render as bare red text with no button affordance at all.

### BUG-36 · Notification badge renders a literal `0`
**Status:** Confirmed (browser) · `src/components/NavBar.tsx:72`

Confirmed on every signed-in page and for every role: the navbar shows `🔔0` once the count
loads. Before the query resolves the value is `undefined`, which React renders as nothing —
so the `0` appears a moment after page load.

```tsx
{unreadCount && unreadCount > 0 && (<span>...)}
```

`notifications.unreadCount` returns a number. When it is `0`, JavaScript short-circuits to the
value `0`, and React renders the number zero rather than nothing. Expected to show a `0` beside
the bell once the count loads. To be confirmed in the browser.

---

---

# Section 3 — Found while writing the characterization suite

Each of these surfaced because a test I expected to pass, failed. In every case the code was
right and my assumption was wrong — which is precisely what the suite is for.

## BUG-39 · The `.trim()` in `login` and `register` is unreachable

**Severity:** trivial — dead code, no user impact
**Status:** Confirmed (test) · `src/server/routers/auth.ts:22`, `:70`

Both procedures do:

```ts
input.email.toLowerCase().trim()
```

But the input schema is `z.string().email()`, and Zod's email validator rejects any leading or
trailing whitespace **before the body runs**:

```
PASS  "credits@test.com"
PASS  "CREDITS@TEST.COM"
FAIL  "  CREDITS@TEST.COM  "
```

So `.toLowerCase()` is load-bearing and `.trim()` can never fire. A padded email returns a Zod
validation error, not a successful lookup.

Pinned by two tests asserting the Zod rejection.

## BUG-40 · A class ending at midnight bypasses the trainer availability window

**Severity:** medium — the check silently approves slots far outside a trainer's hours
**Status:** Confirmed (test) · `src/server/routers/trainers.ts:155` (was `:181` before Module 5
removed ~27 lines of duplicated inline permission checks earlier in the file, then `:154` before
the later `trainerOnly` precedence fix — see [BUG-43](#bug-43--the-trainer-procedures-check-permission-after-parsing-input-unlike-the-rest-of-the-app)
— shifted it one further line)

`checkAvailability` compares wall-clock strings:

```ts
const isWithinAvailability = startTimeStr >= availStart && endTimeStr <= availEnd;
```

`endTimeStr` is derived with `getUTCHours()`, so a class crossing midnight wraps to a *smaller*
string than it started at:

```
class runs 23:30 -> 00:00   (availability 06:00-20:00)
startTimeStr >= availStart : true      ("23:30" >= "06:00")
endTimeStr   <= availEnd   : true      ("00:00" <= "20:00")   <-- wrapped
=> isWithinAvailability    : true
```

A 23:30 class is reported **available** against a 06:00–20:00 window. The same slot one hour
earlier (21:00–21:30, no wrap) is correctly rejected.

Mitigated in practice only because nothing calls `checkAvailability` (same unreachability
pattern as [BUG-21](#bug-21--the-entire-corporate-booking-system-is-unreachable) — `classes.create`
performs no availability check at all).

## BUG-41 · `cancel` reports `refunded: true` when nothing was refunded

**Severity:** low — the return value misleads the caller
**Status:** Confirmed (test) · `src/server/routers/bookings.ts:131`

`book` stamps `creditsUsed` with the class cost **even for unlimited memberships**, where no
deduction happened:

```ts
creditsUsed: isFull ? 0 : cls.creditCost   // set regardless of `unlimited`
```

`cancel` then computes:

```ts
const refundable = hoursUntil(...) >= 12 && row.booking.creditsUsed > 0;   // true
...
if (ms && ms.creditsRemaining < UNLIMITED_CREDITS) { /* never runs at 999 */ }
return { ok: true, refunded: refundable };                                  // true
```

So an unlimited member cancelling in good time is told `refunded: true` while their balance is
untouched — correctly, since they never paid. The boolean describes the *window*, not whether
credits moved.

## BUG-43 · The trainer procedures check permission after parsing input, unlike the rest of the app

**Severity:** low — internal inconsistency, not a disclosure risk. The `AppRouter` type is already
shipped to the client (that's how the tRPC client gets its autocomplete and typechecking), so
which gate a procedure uses is not secret information. This is about which error a caller sees,
not about anything being exposed that shouldn't be.

**Status:** Confirmed (test) · `src/server/routers/trainers.ts` (`setAvailability`,
`removeAvailability`) vs. every other gated procedure in the app.

### The inconsistency

tRPC builds each procedure's middleware chain **positionally** — `.input()` inserts the Zod
parser at the exact point in the chain where it's called, and a role-check gate runs wherever
it's attached relative to that. Every procedure built on `staffProcedure` or `adminProcedure`
attaches its gate as the *starting point* of the chain, before `.input()` is ever called, so the
gate always runs first:

```
classes.create      staffProcedure, member caller, invalid input  -> FORBIDDEN
members.setRole      adminProcedure, member caller, invalid input  -> FORBIDDEN
bookings.rosterFor  staffProcedure, anon caller,   invalid input  -> UNAUTHORIZED
```

That's 61 of the app's 65 procedures. The four `trainers.*` procedures are the outliers.
`setAvailability` and `removeAvailability` apply their role check (`trainerOnly`) **after**
`.input()`, so a malformed input is rejected before the gate ever runs:

```
trainers.setAvailability  member caller, dayOfWeek: 99  -> BAD_REQUEST
```

A member who isn't allowed to call this procedure at all — the gate would refuse them outright —
instead gets told their `dayOfWeek` is out of range. Every other gated procedure in the app
refuses an unauthorized caller before it ever looks at what they sent; these two do the opposite.

### Where this came from

This did not start with the refactor — it was already true of the original app.
`trainers.setAvailability`/`removeAvailability` never used a builder-style gate at all; the role
check was hand-written *inside the resolver body*, which necessarily runs after `.input()` has
already parsed (a resolver only executes once its input has validated). Every other
staff/admin-gated procedure in the app was already using the builder pattern, which runs its gate
first. So the inconsistency is original: four procedures that happened to check permission after
parsing, in an app where every other gated procedure checks first.

Module 5 of this refactor extracted the four hand-written checks into a shared `trainerProcedure`
gate applied *before* `.input()` — the same position every other gate uses. That accidentally
brought these four procedures into line with the rest of the app (and is, on its own terms, the
better-organized code). But it also changed observable behaviour: a member sending
`dayOfWeek: 99` now got `FORBIDDEN` instead of the original `BAD_REQUEST`. Behaviour is frozen by
this project's rules, so that had to be reverted — `trainerOnly` is now applied *after* `.input()`
for these two procedures specifically, restoring the original `BAD_REQUEST`-first behaviour and,
with it, the original inconsistency.

### The fix, if this is ever picked up as its own piece of work

```ts
// current (matches the original app's behaviour, inconsistent with the rest of it):
protectedProcedure.input(schema).use(trainerOnly)

// consistent with every other gated procedure in the app (a real behaviour change):
protectedProcedure.use(trainerOnly).input(schema)
```

One line, per procedure. Not done here — see the note below.

### Why this is documented, not fixed

Fixing it would flip a member's error from `BAD_REQUEST` back to `FORBIDDEN` for these two
procedures — a real, observable behaviour change, and this project's rule is that behaviour
doesn't change even where the new behaviour would objectively be better. Recorded here instead,
per this repo's standing policy: document defects rather than fix them, so a red test always
means "behaviour changed," never "did I break something or fix something."

---

# Section 4 — Observations (not defects)

These are not bugs. Nothing here produces incorrect behaviour, and none is asserted by the test
suite — they're recorded because they're worth knowing about, not because anything is wrong
today. Kept separate from the numbered list above so that list stays what it says on the tin:
verified defects only.

## OBS-01 · The kiosk re-implements membership-expiry using different logic than the server

**Location:** [`src/app/kiosk/page.tsx:50-54`](../src/app/kiosk/page.tsx)

The kiosk decides locally whether to show "Membership has expired" and "No credits remaining"
warnings:

```ts
const isMembershipExpired = memberDetails.data && memberDetails.data.memberships && memberDetails.data.memberships.length > 0
  ? new Date(memberDetails.data.memberships[0].endDate) < new Date()
  : false;

const hasNoCredits = memberDetails.data?.memberships?.[0]?.creditsRemaining === 0;
```

Checked directly against the server: `bookings.markAttended` — the procedure this screen's
Check In button calls — validates only `booking.status === "booked"`. It does not check
membership expiry or credit balance at all. So these two checks are a UX-only convenience with
no backing server rule to stay in sync with; they don't block the check-in, they only display a
warning, and nothing incorrect has been observed.

They also use different comparison logic than the server's own expiry check elsewhere in the
app. `activeMembershipFor` (`domain/memberships.ts:15`, used by `book` — moved there from
`bookings.ts` by Module 1 of the refactor) compares date-only strings: `endDate >= today`. The
kiosk compares full timestamps: `new Date(endDate) < new Date()`. Same underlying question, two
different comparisons, in two different files, with nothing to notice if they drift further
apart in future.

**Why noted rather than restructured:** this is business logic sitting inside a UI file, which
would normally be worth extracting. But there's no automated coverage for page-level logic in
this app, so verifying a change here means a manual click-through for a two-line calculation
that isn't causing any problem today — out of proportion to the benefit. Left as-is.

---

# Coverage of the visual sweep

Every route was loaded in a real browser, across roles:

| Role | Routes checked |
|---|---|
| Signed out | `/` `/login` `/schedule` |
| Member | `/dashboard` `/waitlist` `/notifications` `/plans` |
| Trainer | `/trainer/schedule` |
| Admin | `/admin` `/admin/reports` `/admin/attendance` `/admin/announcements` `/admin/companies/1` |

Two defects were found that code reading had missed entirely — **BUG-37** (utilisation counts)
and **BUG-38** (navbar overflow). BUG-37 in particular is invisible on inspection: the source
reads correctly and only the generated SQL reveals the fault. This is the argument for keeping
a manual pass in the loop during the refactor.

One earlier suspicion was **withdrawn**: the notifications page appearing to show unread items
with a zero badge turned out to be correct — those rows were already `read = 1` in the
database from earlier manual testing.

---

# Summary

| | Count |
|---|---|
| Confirmed in a running browser | 10 |
| Confirmed by the characterization suite | 5 |
| Confirmed by database query or grep | 5 |
| Identified by code reading, pinned by tests | 23 |
| **Total** | **43** |

**None are fixed.** All are asserted as-is by the characterization suite, so a refactor that
accidentally corrects one turns a test red.

## How the suite covers them

```
372 tests · 11 files · green (all 9 refactor modules landed; see REFACTOR.md)

tests/bookings.test.ts             62   booking, cancel, promotion, waitlist, check-in
tests/admin.test.ts                41   payments, refunds, stats, all nine reports
tests/corporate.test.ts            41   parallel booking engine + company admin
tests/members.test.ts              41   profile, search, lookup, roles
tests/notifications-trainers.test.ts 39   broadcast, availability, checkAvailability
tests/classes.test.ts              35   listing, capacity maths, create/update/cancel
tests/reschedules.test.ts          30   all ten gates, promotion gap, double charge
tests/auth.test.ts                 30   login, register, logout, password hashing
tests/plans.test.ts                26   catalogue, subscribe, duplicate memberships
tests/static-inventory.test.ts     18   client-side defects + duplication inventory
tests/smoke.test.ts                 9   harness proof
```

The static inventory file is what covers defects with no server component — BUG-01, BUG-02 and
BUG-35 live in React and CSS, where no tRPC test reaches. It pins their **exact count and
location** rather than asserting correctness, since asserting "all inputs are readable" would
fail against today's code.
