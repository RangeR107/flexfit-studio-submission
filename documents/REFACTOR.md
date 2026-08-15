# Refactor — what was done, and what wasn't

This is the retrospective: every refactor actually executed, in order, with why it was worth
doing and how it was verified — plus everything that was considered and deliberately **not**
done, with the reasoning recorded so the decision can be checked later.

For *why this structure and not another*, see [`ARCHITECTURE.md`](./ARCHITECTURE.md). For the
behaviour contract every module had to preserve, see [`BEHAVIOUR.md`](./BEHAVIOUR.md). For the
41 pre-existing defects left untouched on purpose, see [`BUGS.md`](./BUGS.md).

---

# 1. How every module was verified

The same five steps, every time, no exceptions:

```
1. npx vitest run     → confirm the suite is green before starting
2. move / split / extract     → structure only, never logic
3. npx tsc --noEmit            → clean
4. npx vitest run     → green again
5. stop, report the diff
```

A red test at step 4 meant stop and show the failing test — never adjust the test to match the
new output. This happened for real twice (Module 5, Module 7 — see below) and both times the
fix was to the code or the test's own correctness, never to loosen what it asserted about
behaviour.

No commit was made at any point — `CLAUDE.md`'s standing rule is that the user commits, which
took precedence over the brief's own suggestion to commit after each module.

---

# 2. The 9 modules, in execution order

## Module 1 · `domain/` extraction

**What moved:** `hoursUntil` (duplicated byte-identical across `bookings.ts`, `reschedules.ts`,
`corporate-bookings.ts`) → `domain/time.ts`. `activeMembershipFor` (duplicated byte-identical
across `bookings.ts`, `reschedules.ts`) → `domain/memberships.ts`. `UNLIMITED_CREDITS` (declared
once, compared inline in five places, two of them UI files hardcoding the raw `999`) →
`domain/credits.ts` plus a shared `isUnlimited()` helper. The three cancellation/reschedule
windows (three files, three names, three values) → `domain/policy.ts`, kept as three distinct
constants.

**Why:** these were the only duplications in the whole codebase provable as byte-identical by a
mechanical diff, not just similar-looking — the strongest possible evidence bar. Static tests in
`tests/static-inventory.test.ts` assert the identical bodies before the merge, which is what
makes this "proven safe" rather than "probably fine."

**Also found and included:** `isOwner || isStaff`, an identical 3-line authorization check
duplicated in both `bookings.cancel` and `corporateBookings.cancel`. Not a candidate for a
`trpc` *gate* — it needs the booking's owner, which isn't known until after a database query —
but a same-diff duplication, so it moved to `domain/authorization.ts` as `isOwnerOrStaff`.

**Verified:** all 5 domain functions/constants confirmed byte-identical to their originals before
moving; full suite green after.

## Module 2 · `server/trpc.ts` split

**What moved:** the 58-line file mixing session/context resolution with the four authorisation
gates → `trpc/context.ts` (who is this) + `trpc/procedures.ts` (what are they allowed to do).

**Why:** the brief's own named example of a file doing two unrelated jobs. Every test in the
suite depends on these gates, making this the highest-coverage module in the plan despite being
early — a natural place to prove the split pattern before using it on riskier files.

**Verified:** full suite green (every test touches a gate, directly or via `createCaller`).

## Module 3 · `members.ts` split

**What moved:** `members.ts` (162 lines, self-service **and** staff administration) →
`members.ts` (thinned to `profile`, `updateProfile`) + `staff-directory.ts` (`search`, `byId`,
`setActive`, `setRole`, `lookupByEmailOrPhone`). Both merged back into the single `trpc.members`
namespace at `_app.ts`.

**Why:** an audience mix — a member reading their own profile and an admin searching every
member are different jobs sharing a file only because they happen to touch the `users` table.

**Caught here, not before shipping:** spreading two full `router()` instances together
(`router({ ...router(a), ...router(b) })`) compiles but silently breaks TypeScript's generated
union type, cascading type errors into four unrelated files. Root-caused with a standalone throw-
away test script, fixed by exporting **plain procedure objects** from each split file instead of
calling `router()` inside them, and building the real router exactly once at `_app.ts`. Every
later split (Modules 4, 6, 8) reused this pattern from the start.

**Verified:** 41 tests green.

## Module 4 · `admin.ts` split

**What moved:** `admin.ts` (268 lines: dashboard stats, revenue reporting, attendance reporting,
three unrelated audiences of *reader*, one file) → `admin/dashboard.ts` (`stats`, powering
`/admin`), `admin/revenue.ts` (`revenueByMonth`, `revenueByMethod`, `refundCount`,
`expiringMemberships`, powering `/admin/reports`), `admin/attendance.ts`
(`checkinsPerDay`, `topTrainers`, `noShowList`, `classUtilisation`, powering
`/admin/attendance`). Merged back into the single `trpc.admin` namespace.

**Why:** one file per consuming page, rather than one file trying to serve three pages' worth of
unrelated queries. `classUtilisation` (BUG-37, the broken "no join" query) moved with the rest of
`attendance.ts` — its no-join subquery pattern was copied exactly, not touched.

**Verified:** 41 tests green, including the BUG-37 regression test that would fail if a join were
ever accidentally added.

## Module 5 · `trainerProcedure`

**What changed:** four identical hand-written role checks (`if (ctx.user.role !== "trainer")
throw …`), one per `trainers.*` procedure, replaced with a single `trainerProcedure` gate in
`trpc/procedures.ts`. `checkAvailability`'s different check (`trainer` **or** `admin`, different
message) was deliberately left alone — it isn't the same rule.

**Why:** the same three lines, copy-pasted four times, is exactly the kind of duplication that
silently drifts — a fifth copy pasted with a typo would fail differently from the other four with
no test catching the inconsistency until it mattered.

**Caught here:** a test written for this module asserted zero occurrences of the role-check
string, without accounting for `checkAvailability`'s legitimately different, un-migrated check
containing a similar substring once. The test was wrong, not the code — fixed the test's
assertion, not the source.

**Verified:** ~25 tests green; access level and every rejection message unchanged.

**Caught here, on a later review — a real behaviour change this module introduced:** tRPC builds
each procedure's middleware chain positionally: `.input()` inserts the Zod parser at the exact
point it's called, and whatever runs before that position runs before parsing, whatever runs
after runs after. The four original hand-written checks lived *inside the resolver body*, which
only ever runs after `.input()` has already parsed — so a malformed input was always rejected
with `BAD_REQUEST` before the role check ever ran. `trainerProcedure`, as built above, attaches
its check as the *start* of the chain, before `.input()`. For `upcomingClasses` and
`availability` that's invisible, since neither takes input. For `setAvailability` and
`removeAvailability` it isn't: a signed-in member sending `dayOfWeek: 99` went from `BAD_REQUEST`
(original) to `FORBIDDEN` (this module) — a real, user-visible behaviour change, found and proven
against the original code at `c33f54c` in an isolated git worktree.

The fix keeps the deduplication and restores the ordering: `trainerOnly` (the check, now exported
standalone) is applied *after* `.input()` specifically for these two mutations —
`protectedProcedure.input(schema).use(trainerOnly)` — while `upcomingClasses` and `availability`
keep using the pre-composed `trainerProcedure` gate, since they have no input for the ordering to
matter against. Both mutations are now pinned by two tests asserting `BAD_REQUEST` before
`FORBIDDEN`, and those same two tests were run against the original pre-refactor code in a scratch
worktree and pass there too — proof the restored behaviour is the original, not a third variant.

**The trade-off, stated plainly:** the reverted version is worse code. `trainerProcedure` applied
uniformly, gate-first, is how every other role-gated procedure in this app is built — 61 of its 65
procedures authorize before parsing input. These two are now the deliberate exception, restored
to match an inconsistency that was already there in the original app, because this project's rule
is that behaviour does not change, even when the new behaviour would objectively be better. That
trade-off — knowingly shipping the worse-organized code because the alternative is an unauthorized
behaviour change — is the point of a behaviour-preserving refactor, and it's why it's written up
here rather than quietly kept as the "improved" version. The underlying inconsistency itself is
now documented as [BUG-43](./BUGS.md#bug-43--the-trainer-procedures-check-permission-after-parsing-input-unlike-the-rest-of-the-app),
not fixed — the same policy as every other defect in this codebase.

## Module 6 · `bookings.ts` split

**What moved:** `bookings.ts` (405 lines: three member procedures, five staff/front-desk
procedures) → `bookings.ts` (member: `mine`, `book`, `cancel`, `waitlisted`) + `front-desk.ts`
(staff: `markAttended`, `rosterFor`, `upcomingForMember`, `checkinCountFor`). Merged back into
`trpc.bookings`.

**Why:** the single highest-risk, highest-value split in the plan — a member booking a class and
a receptionist checking someone in are unrelated jobs, and this file was the largest and most
behaviourally dense in the codebase (credit arithmetic, waitlist promotion, seven-gate
validation).

**Verified:** 61 tests green — the largest single test file in the suite, covering every gate
order and every documented booking-related bug (BUG-05 through BUG-14).

## Module 7 · `reschedules.ts` dedup

**What moved:** the ten-gate validation duplicated ~120 lines apart between `reschedule` (which
throws) and `validateReschedule` (which returns `{ valid, reason }`) → a single
`reschedule-policy.ts` exporting `checkReschedule`, called by both. `reschedules.ts` itself
thinned to the two procedures.

**Why:** the two copies were logically identical but syntactically forked — a change to gate 6
in one had no mechanical link to gate 6 in the other. BUG-18 already documented the risk (the
`reason` strings and thrown messages matched only by convention, not by construction); this
module removes the risk rather than just documenting it, since the fix here has zero behaviour
cost — both call sites keep exactly their existing output shape.

**Caught here, twice:**
- While editing `reschedules.ts`, its unrelated `history` procedure's 5-subquery SQL query was
  accidentally overwritten with a placeholder mid-edit. Caught by re-reading the file before
  running tests, restored exactly.
- Two tests failed after the move for legitimate reasons, not because behaviour changed: one
  asserted `reschedules.ts` imports `hoursUntil` directly (it now goes through
  `reschedule-policy.ts`) — fixed the assertion. One asserted no router imports `@/db` directly,
  which `reschedule-policy.ts` does as a **type-only** import (`import type { db as Db }`,
  erased at compile time, no runtime dependency) — fixed the test's regex to distinguish
  type-only imports from real ones, rather than loosen the protection itself.

**Verified:** 30 tests green, plus the two corrected structural tests confirming they now assert
the right thing.

## Module 8 · `corporate-bookings.ts` split

**What moved:** `corporate-bookings.ts` (325 lines, member and staff procedures mixed) →
`corporate-bookings.ts` (member) + `corporate-front-desk.ts` (staff). Merged back into
`trpc.corporateBookings`. **Not** merged with the personal booking engine — see
[`ARCHITECTURE.md`](./ARCHITECTURE.md) §6, D-3, for the four verified behavioural divergences
that make that merge unsafe.

**Why:** the same audience-mixing pattern as Module 6, applied to the corporate engine's own
file. Initially scoped out as "not required" — every procedure here was already correctly
grouped by permission level, with no drift like the one that motivated Module 6, and the engine
has zero UI callers. Reinstated on final scope review: consistency with the personal engine's
split was judged worth it even without an active-drift justification, once the user's approved
final scope explicitly included it.

**Verified:** 41 tests green, including the `corporate.test.ts` divergence test asserting the
pool-affordability check specifically.

## Module 9 · Company detail page split

**What moved:** `admin/companies/[id]/page.tsx` (255 lines: page layout, top-up form, add-member
form with live search, members list, recent bookings — four independently-stateful features in
one component) → the page (~85 lines) + `components/company/{top-up-form, add-member-form,
members-list, recent-bookings}.tsx`.

**Why:** the clearest case in the whole codebase of rule 4 (multiple genuinely independent,
stateful features, zero existing separation) — each of the four pieces owns its own state and its
own mutation, with no shared logic between them.

**Design decision made before writing code:** the top-up and add-member features each split into
**two** components, not one — a `SummaryCard` (grid child, stays in the page's 2-column grid) and
a `FormPanel` (full-width sibling **below** the grid in the original markup, not inside it).
Bundling summary + form into one component would put the expanded form inside a grid cell instead
of full-width whenever it opened — a layout regression no tRPC test could ever catch. Recognized
by reasoning through the CSS Grid + conditional-render semantics before implementing, then
confirmed visually afterward.

**Behaviour difference caught after initial implementation, then fixed:** extracting the top-up
amount and member-search query into their own components meant they unmounted (state destroyed)
on close, where the original page-level state survived being hidden and reopened — a half-typed
amount that used to persist through cancel + reopen would have been lost. Fixed by lifting
`topUpAmount`, `memberQuery`, and the search query itself back up to the page, passed down as
props — exactly mirroring the original's "state lives in the page, only visibility toggles"
shape. Verified in-browser: typing an amount, cancelling, and reopening now shows the same value,
matching the pre-refactor page exactly.

**Verified:** static-inventory's client-boundary test updated from 18 to 22 files (the four new
components); full suite green; manual browser pass confirmed the page's visual layout, and the
state-persistence fix, both match the original.

---

# 3. Skipped refactors

Things proposed, or actively looked for, and **not done** — with the reasoning recorded so the
decision can be checked or revisited later.

## The rule that decided this list

A refactor is only *required* if at least one of these is true, and provable:

1. **The duplicated code is byte-identical.** A future fix to one copy silently fails to reach
   the others. Not a judgment call — a `diff` either agrees or it doesn't.
2. **The file mixes permission levels, and mixing has already caused a real mistake** — a
   procedure landed in the wrong place, or the same wrong-permission mistake has already happened
   elsewhere in this codebase.
3. **The file's size or lack of structure has already let a real bug hide in it** — not
   hypothetically, demonstrably (this is exactly how BUG-37 survived three readings).
4. **The file holds multiple genuinely independent, stateful features with zero existing
   separation**, at a size where that's a real practical burden.

Everything below was checked against this list and **did not clear it**. "It's technically two
jobs" or "it would probably help later" is not, on its own, enough — that reasoning is what got
two early proposals cancelled, and applying it inconsistently to some files and not others would
have been worse than not applying it at all.

## UI files

### `src/app/trainer/schedule/page.tsx` (230 lines)

**Considered:** splitting into a class-list component and an availability-editor component.

**Skipped because:** the class-list half is *already* a self-contained function (`ClassCard`),
with its own props and its own two queries — someone already drew this boundary. Moving an
already-separated function into a separate *file* changes file count, not risk. There is no
permission dimension in this file at all (both halves are trainer-only), and no evidence either
half has ever drifted or been misused. Rule 4 requires the mixing to be a real burden; here the
separation already exists structurally, just not physically.

### `src/app/kiosk/page.tsx` and `src/app/dashboard/page.tsx`

**Considered:** extracting two membership/credit checks out of the kiosk page into their own
file, plus splitting the kiosk into a search panel and a check-in panel.

**Skipped because:** the search-then-act flow is one job in two steps, not two unrelated jobs —
closer to a two-page form than to a page mixing separate features. The two extracted checks would
have been real (they're business logic sitting in a UI file), but they don't correspond to any
actual server-side rule, aren't causing incorrect behaviour, and there's zero test coverage for
page-level logic in this app — so verifying the extraction would mean a manual click-through for
a two-line calculation that isn't a live problem. Recorded instead as **OBS-01** in `BUGS.md`,
since it's worth knowing about even though it isn't worth restructuring. Dashboard needed nothing
beyond what the `domain/` extraction (Module 1) already gives it.

### `src/app/admin/companies/page.tsx` (168 lines)

**Considered:** splitting into a company-list component and a create-company-form component.

**Skipped because:** all six pieces of state in this file belong to *one* thing — the create
form. The list itself holds no state and does no work beyond rendering. That's not two features
tangled together; it's one feature (manage the list of companies) with a standard "add one more"
form attached, the single most common shape in web apps. Compare this to the company *detail*
page (Module 9), which does clear rule 4 — that one has two to four independently-stateful
features with no existing separation at all. This file doesn't have that shape.

## Server files

### `src/server/trpc.ts`, kept as one file — then split anyway (Module 2)

**Originally considered and skipped:** despite being a clean textbook illustration of the brief's
own example (a file doing two unrelated jobs), there was no *evidence* behind splitting it — at
58 lines it was smaller than every file that clearly needed splitting, nothing had ever gone
wrong from the two concerns sharing a file, and the one measurable side effect (importing a
permission check also opens a database connection) was tested and confirmed harmless — the
connection is a cached singleton.

**Why it happened anyway:** on a full sweep applying one consistent necessity standard to every
remaining candidate, this file was reinstated alongside `corporate-bookings.ts` below, on the
same final-scope basis — see Module 2 above for what was actually done and why it was
low-risk regardless of the weaker initial justification.

### `src/server/routers/corporate-bookings.ts`, audience split — also done anyway (Module 8)

**Originally considered and skipped:** unlike `bookings.ts`, where `waitlisted` had visibly
drifted to the wrong place in the file, every procedure here was already correctly grouped by
permission level — no drift had happened *in this file*. And critically, zero screens in the app
call any procedure in it; it's dead code over HTTP. "Someone will build the corporate UI
eventually and this will help them" was raised and initially accepted, then rejected as the same
speculative reasoning that got the trainer-page and companies-list splits cancelled.

**Why it happened anyway:** see Module 8 above — reinstated on final user-approved scope,
weighing consistency with the personal engine's split over the lack of an active-drift
justification.

### `src/server/routers/classes.ts` (155 lines)

**Considered:** whether mixing `publicProcedure` (`list`, `byId`) with `staffProcedure`
(`create`, `update`) and `adminProcedure` (`cancel`) is the same risky pattern found in
`bookings.ts` and `members.ts`.

**Skipped because:** it isn't the same pattern. In `bookings.ts` and `members.ts`, permission
varied by **audience** — the same kind of action, restricted to different people, mixed in one
file. Here permission varies by **verb** — reading is open, writing is restricted — which is the
normal shape of almost any resource in any app. There's also no risk of confusion in practice:
`create`, `update` and `cancel` have **zero UI callers**, so there's no active feature where
someone could paste a new endpoint into the wrong spot and accidentally weaken it.

### `src/server/routers/plans.ts` (100 lines)

**Considered:** the same question as `classes.ts` — `list` is public, `subscribe` is any
signed-in user, `create`/`setActive` are admin.

**Skipped because:** same answer. Permission varies by verb, not by audience. Normal shape, no
drift, no evidence of risk.

### `src/server/routers/payments.ts`, `notifications.ts`, `auth.ts`, `admin-companies.ts`

**Considered and skipped, briefly, for the same reason each time:** no permission-audience
mixing, no duplicated logic, no file large enough to hide anything, no observed drift. Each is a
single coherent feature area.

### The `setActive` / `updateActive` toggle pattern

**Found while looking for more duplication:** `members.setActive`, `plans.setActive` and
`admin-companies.updateActive` all take the identical input shape
(`{ id: number, active: boolean }`) and do a near-identical "flip a boolean column" update.

**Skipped because:** only two of the three are actually identical in behaviour —
`admin-companies.updateActive` checks the row exists first and throws `NOT_FOUND` if not; the
other two don't. A shared helper would either need to special-case that difference or silently
add an existence check to the two that don't have one — a behaviour change. It's also not a
*business rule* that can drift the way `hoursUntil` or the reschedule policy can — it's a
six-line mechanical database write, repeated because there's no generic way to write "toggle a
boolean on any table" in Drizzle without losing type safety on which table has which columns. The
cost of a real abstraction here is higher than the three call sites it would save.

## Styling

### Repeated inline style objects across the UI

**Found while looking for more duplication:** `style={{ borderColor: "var(--border)" }}` appears
**29 times across 9 files**, and a longer compound pattern (`className="panel divide-y"
style={{ borderColor: "var(--border)" }}`) appears **13 times**.

**Skipped because:** this is the largest single duplication count found anywhere in the audit,
and also the one most dangerous to touch. It's pure CSS with zero automated coverage — nothing in
this app tests what a page looks like. Consolidating 29 call sites into one shared class or
constant means trusting, by eye, that all 29 are pixel-identical today and will remain so after
the change, across every screen and every role. Given the project's constraint that visual
changes count as behaviour changes, and given this exact kind of gap (styling that should be a
CSS class but is written inline everywhere instead) is already the root cause of two documented
bugs (BUG-02, BUG-35), touching this without also being able to verify it visually is the wrong
trade — the risk of a silent visual regression outweighs the tidiness gained.

### `src/db/seed.ts` (370 lines)

**Considered:** whether its size and repetition warrant a split.

**Skipped because:** it's a standalone script run once via `npm run db:seed`. It's not imported by
any application code, not reachable over HTTP, and has no bearing on the app's runtime behaviour
— only on what test data exists. Out of scope for a behaviour-preserving refactor of the
application itself.

---

# 4. Final verification

Checked once all 9 modules were complete, per the plan's own definition of done:

- **383/383 tests green** (grew from the pre-refactor baseline of 369: +3 static-inventory
  assertions covering Module 9's new files, +2 pinning the `trainerOnly` precedence fix — see
  [BUG-43](./BUGS.md#bug-43--the-trainer-procedures-check-permission-after-parsing-input-unlike-the-rest-of-the-app)
  — +9 in `format.test.ts`, added after this section was first written)
- **`npx tsc --noEmit` clean**
- **`git diff` on `src/db/schema.ts` is empty** — the schema was never touched
- **A full manual browser pass across all 15 routes and all four roles** (member, trainer, staff
  front-desk, admin), confirming no visual or behavioural regression outside the one page Module
  9 changed, and confirming the schedule page's pre-existing BUG-01 infinite loop is unchanged
  (present before the refactor, present after, never in scope to fix)
- **`ARCHITECTURE.md` updated to reflect what was actually built**, including where it diverged
  from the pre-execution plan (the flatter `routers/` layout instead of a nested `modules/`
  tree, the plain-object router-merge pattern, the two-piece UI split design) — not just the
  aspirational structure written before any code moved
- **Every execution-time judgement call recorded** — in `ARCHITECTURE.md` §6 (the decision
  record) and inline above, not left only in chat history

## What this safety net does not cover

Stated plainly, because naming the boundary is what makes the coverage inside it credible:

- **No UI rendering.** Every test calls a tRPC procedure directly via `createCaller` — never
  through a React component, never through a browser. Module 9 (the company detail page split)
  is verified only by a manual browser pass, not by any automated test, and is consequently the
  one change in this entire refactor with **no regression protection going forward**. A future
  edit that silently breaks that page's rendering will not fail a single test.
- **No HTTP layer.** `src/app/api/trpc/[trpc]/route.ts` and superjson serialisation are never
  exercised — tests call the router in-process, skipping the actual request/response cycle a
  real browser or client would go through.
- **No `src/db/seed.ts`.** Out of scope per [§3](#3-skipped-refactors) — it's a standalone
  script, not application code, and nothing in the suite touches it.
- **No visual regression.** Nothing pins CSS or layout beyond what a DOM-structure assertion
  could catch, and no such assertion exists today. A change that keeps every prop, every return
  value, and every class name identical while still rendering wrong would pass this entire suite.
