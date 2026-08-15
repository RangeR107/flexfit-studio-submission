# Architecture — why this structure

This document answers one question: **why this layout, and not something else?**

It is deliberately about the reasoning, not the file tree. The tree that was actually built is
in §2 below; what was done module by module, with reasoning, is in
[`REFACTOR.md`](./REFACTOR.md). This document also folds in every judgement call made during
the refactor — previously a separate `DECISIONS.md` — so the reasoning and its record live in
one place.

---

# 1. What the code looked like

Five developers over two years, none of whom spoke to each other. The git history reads as five
features bolted onto an original build:

| Commit | Added |
|---|---|
| `e95e44f` | the original app — auth, plans, classes, bookings, payments, admin |
| `c311f27` | notifications + announcements |
| `7b4a4cd` | trainer availability + revenue reports |
| `5475556` | kiosk + attendance |
| `b0af75b` | corporate memberships — **a second, parallel booking system** |
| `4425b7b` | reschedule + waitlist page |

Every layer added its own copy of whatever it needed. The result:

- `hoursUntil` written **three times**, byte-identical
- `activeMembershipFor` written **twice**, byte-identical
- `validateReschedule` — ~120 lines reproducing every check in `reschedule`
- `corporate-bookings.ts` — 325 lines mirroring `bookings.ts`, but **not identically**
- the same trainer role check written **four times**, plus a fifth, genuinely different rule in
  `checkAvailability` (trainer **or** admin, a different message) that looked similar but wasn't
- the `999` unlimited convention compared against in five separate places

And files that had grown to hold several unrelated jobs at once:

| File | Lines | Jobs it holds |
|---|---|---|
| `server/trpc.ts` | 58 | session/context creation **and** the four authorisation gates |
| `routers/bookings.ts` | 405 | member self-service **and** front-desk staff tools |
| `routers/members.ts` | 162 | member self-service **and** staff administration |
| `routers/admin.ts` | 268 | dashboard stats **and** revenue **and** attendance reporting |
| `app/kiosk/page.tsx` | 182 | data fetching, business rules, and presentation |

---

# 2. The structure chosen

Two ideas, and only two.

## Idea 1 — a `domain/` layer with no framework in it

Pure functions and constants that express the gym's rules, importing nothing from tRPC,
Next.js, or Drizzle:

```
src/domain/
  time.ts          hoursUntil
  credits.ts       UNLIMITED_CREDITS, isUnlimited
  policy.ts        the three cancellation/reschedule windows, each named
  memberships.ts   activeMembershipFor
```

**Why a separate layer rather than a `shared/utils.ts`:** "utils" is where unrelated things go
to accumulate — it is how this codebase got into trouble in the first place. `domain/` has an
entry test: *would this still make sense if we replaced tRPC with REST tomorrow?* `hoursUntil`
and the 999 rule pass. A Drizzle query does not.

This is the layer that makes *"pull repeated logic into one place instead of four"* concrete
and checkable.

## Idea 2 — routers by domain, split by audience where a file serves two

The plan going in sketched a deeper `server/modules/<domain>/{router.ts, service.ts}` tree, one
folder per domain. What actually got built is flatter, and deliberately so — see the note at the
end of this section for why the plan changed shape during execution.

```
src/server/
  trpc/
    context.ts        cookie → session → user
    procedures.ts     public / protected / staff / admin / trainer gates
  routers/
    _app.ts            appRouter assembly — every split module is merged here exactly once
    auth.ts
    members.ts          self-service: profile, updateProfile
    staff-directory.ts  staff administering other accounts: search, byId, setActive, setRole,
                         lookupByEmailOrPhone — merged back into the `members` namespace
    plans.ts
    classes.ts
    bookings.ts          member self-service: mine, book, cancel, waitlisted
    front-desk.ts        staff check-in tools: markAttended, rosterFor, upcomingForMember,
                         checkinCountFor — merged back into the `bookings` namespace
    reschedules.ts       thinned: the two procedures, calling reschedule-policy.ts
    reschedule-policy.ts the shared ten-gate check, used by both `reschedule` and
                         `validateReschedule`
    corporate-bookings.ts    member-facing half of the corporate engine
    corporate-front-desk.ts  staff half — merged back into the `corporateBookings` namespace
    admin-companies.ts
    payments.ts
    notifications.ts
    trainers.ts
    admin/
      dashboard.ts       admin.stats — powers /admin
      revenue.ts         revenueByMonth, revenueByMethod, refundCount, expiringMemberships —
                         powers /admin/reports
      attendance.ts      checkinsPerDay, topTrainers, noShowList, classUtilisation (BUG-37
                         lives here) — powers /admin/attendance
                         — all three merged back into the single `admin` namespace
  domain/
    time.ts              hoursUntil
    credits.ts           UNLIMITED_CREDITS, isUnlimited
    policy.ts            the three cancellation/reschedule windows, each named
    memberships.ts       activeMembershipFor
    authorization.ts     isOwnerOrStaff — found mid-refactor, see REFACTOR.md
  components/
    company/              top-up-form.tsx, add-member-form.tsx, members-list.tsx,
                          recent-bookings.tsx — extracted from admin/companies/[id]
```

No `service.ts` files exist. Where a domain's logic was non-trivial enough to warrant separating
from its procedure definitions — reschedule's ten-gate check — it got its own file
(`reschedule-policy.ts`) named for what it *is*, not for a generic layer-name every domain was
forced into whether it needed one or not. Everywhere else, validation, the database calls, and
response shaping stayed together in one router file, exactly as before. Splitting every domain
into a `router.ts` + `service.ts` pair regardless of whether the logic was complex enough to
earn the separation would have doubled the file count for files like `notifications.ts` (76
lines, four thin procedures) for no benefit.

**Where a router serves two audiences, it splits by audience, not by table**, and the split
files are merged back into a single namespace at `_app.ts` rather than becoming two public
namespaces. `bookings.ts` mixed member procedures with staff procedures — a member booking a
class and a receptionist checking someone in are different jobs that happen to touch the same
table. They became `bookings.ts` and `front-desk.ts`, both still exposed as `trpc.bookings.*`.
Same pattern for `members.ts` / `staff-directory.ts` and `corporate-bookings.ts` /
`corporate-front-desk.ts`.

**Why the plan's `modules/` tree did not survive contact with execution:** the plan assumed
every domain needed the same two-file shape (`router.ts` + `service.ts`) and a folder of its
own. In practice most domains had no logic worth separating from their procedures — wrapping
`notifications.ts` in a `notifications/router.ts` folder would have added a directory level with
nothing in it but that one file. Flattening back to `routers/*.ts`, with a subfolder only where
one already existed for a reason (`admin/`, one file per consuming page) and a second file only
where the logic justified it (`reschedule-policy.ts`), keeps the same audience-splitting idea
the plan called for without manufacturing structure the code didn't ask for. This is itself an
instance of the brief's own instruction — don't add structure beyond what a file's actual jobs
require.

---

# 3. Alternatives considered and rejected

## Rejected — leave the flat `routers/` folder and only extract helpers

**The case for it:** smallest possible diff, lowest risk, and it does fix the duplication.

**Why not:** it addresses only half the brief. *"Break up files that have grown too big"* and
*"if a file is doing two unrelated jobs, it probably shouldn't be"* are separate instructions
from *"pull repeated logic into one place"*. `bookings.ts` at 405 lines mixing two audiences
would survive untouched. This was the tempting option and it under-delivers.

## Rejected — full vertical slices with the UI colocated

```
src/features/booking/{ ui/, api/, domain/ }
```

**The case for it:** genuinely modern, and everything about one feature lives together.

**Why not, specifically:** the App Router derives URLs from folder paths. `src/app/schedule/`
*is* `/schedule`. Moving pages under `features/` either changes every URL — a behaviour change,
which Section B forbids outright — or requires re-export shims in `app/` that add indirection
while pretending to be colocation.

There is also a shape mismatch. All 18 client files call **one** tRPC endpoint through **one**
generated client. There is no per-feature API boundary to slice along; the "API layer" is a
single `appRouter`. Vertical slices would be a costume over a structure that is not actually
vertical.

## Rejected — controller / service / repository layering

```
src/server/{ controllers/, services/, repositories/ }
```

**The case for it:** conventional, and it separates data access from logic.

**Why not:** it multiplies files without removing duplication. The 133 database calls are
already funnelled through one place — `ctx.db` — which is exactly what a repository layer
exists to achieve, and which is *already true* here. Adding repositories would mean writing a
wrapper per table and rewriting 133 call sites, with the payoff being an abstraction nobody
asked for. It also groups by technical role, so `bookings` logic would end up split across
three folders that must be edited together — the opposite of what a five-developer codebase
needs.

## Rejected — merging the two booking engines

The single most tempting consolidation: 325 lines of `corporate-bookings.ts` that look like a
copy of `bookings.ts`.

**They are not the same.** Waitlist promotion, side by side:

```ts
// bookings.ts — no affordability check; clamps to zero
if (ms && ms.creditsRemaining < UNLIMITED_CREDITS) {
  creditsRemaining: Math.max(0, ms.creditsRemaining - row.cls.creditCost)
}

// corporate-bookings.ts — refuses to overdraw; promotes FREE if short
if (company && company.creditPoolBalance >= row.cls.creditCost) {
  creditPoolBalance: Math.max(0, company.creditPoolBalance - row.cls.creditCost)
}
```

Four behavioural divergences in total — the cancellation window (12h vs 24h), the 999 unlimited
concept (absent corporately), the affordability check above, and how check-ins are recorded.
Merging them means picking one behaviour, which changes the other. That fails Section B.

**Decision: they stay separate**, with shared *pure* pieces (`hoursUntil`, capacity arithmetic)
lifted into `domain/` and the divergent parts left where they are, commented with what differs
and why. Recorded in §6, D-3 below.

This is the answer I would defend hardest. Consolidating them would look like better work and
would silently break the app.

## Rejected — changing the database schema

Considered seriously; the brief explicitly permits it. Declined. Full reasoning in §6, D-1 below
— in short, every schema change worth making is a *bug fix*
(unique constraints, a real timestamp type, `payments.companyId`), and this exercise documents
bugs rather than fixing them. Changing the schema without changing behaviour would be motion
without progress.

---

# 4. What this structure is optimised for

Honestly stated, because it is not optimised for everything.

**Optimised for: finding where a rule lives.** "Where is the cancellation window?" has one
answer — `domain/policy.ts`. Today it has three, in three files, with three different values
and no cross-reference.

**Optimised for: a new developer touching one feature.** A module folder is a complete unit of
work. The five-developers-never-spoke failure mode came from features growing sideways into
each other's files.

**Optimised for: reviewable diffs.** Every module moves independently with the full test suite
run in between, so a regression is attributable to one step.

**Not optimised for: fewest files.** 14 server files (13 routers + `trpc.ts`) became 21 (19
router files, including the unchanged `_app.ts` assembly point, plus `trpc/context.ts` and
`trpc/procedures.ts`) — plus 5 new `domain/` files and 4 new `components/company/` files. That
is a real cost, accepted deliberately, because the brief asks for large files to be broken up
and several of them were doing two or more jobs at once.

**Not optimised for: reuse between the two booking engines.** See above. The duplication is
kept on purpose and documented.

---

# 5. Constraints that shaped the design

Non-negotiables from the brief and `CLAUDE.md`, and how the structure respects each:

| Constraint | How the structure honours it |
|---|---|
| Behaviour must not change | Nothing moved without the full suite green on both sides — 369 tests at the start, 372 by the end as static-inventory assertions grew to cover Module 9's new files |
| URLs must not change | `src/app/` keeps its exact shape; only page *internals* are thinned |
| Access levels must not change | The four original gates moved to `trpc/procedures.ts` unchanged; a fifth, `trainerProcedure`, was added in Module 5 to replace four identical hand-written checks — same rejection message, same rule, just a real gate instead of copy-pasted code |
| Error strings must not change | Messages stay attached to the procedure that throws them |
| Zod defaults must not change | Input schemas move with their procedures, never rewritten |
| Schema stays as-is | No `db/schema.ts` edit; the test DDL snapshot depends on it |
| Bugs are preserved | Including BUG-37, where correctness depends on a query having **no join** |

That last row is the sharpest constraint in the project and deserves stating plainly:
`admin.classUtilisation` is broken **because it has no join**, and `classes.list` is correct
**because it has one**. Adding a join while tidying would silently fix one and adding a join
elsewhere would silently break the other. Both are pinned by tests.

---

# 6. Decision record

Judgement calls made during the refactor, each with what was considered and why it went the way
it did. Written so the reasoning survives without me in the room.

## D-1 · Leave the database schema unchanged

**Decision:** `src/db/schema.ts` is not modified.

**Status:** decided before any code moved, confirmed unchanged at the end — `git diff` on the
file is empty.

### What the brief allows

> *"Staying in TypeScript and leaving the database alone is fine. Going further and changing the
> data model is also fine if you think the design needs it. We're not after a particular depth,
> we're after a decision you can defend."*

Both paths score equally. What matters is the defence.

### What I would change, if changing it were in scope

The schema has real problems, all documented:

| Problem | Bug |
|---|---|
| No unique constraint on `(class_id, user_id)`, `(user_id, company_id)`, `(trainer_id, day_of_week)` — all enforced by select-then-insert, which fails under concurrency | BUG-33 |
| Timestamps are `text` in three different formats; `booked_at` has one-second resolution, which is why every waitlist position reads `#1` | BUG-12, BUG-34 |
| `payments` has no `company_id`, so corporate income is structurally invisible to every revenue report | BUG-22 |
| `checkins.booking_id` is nullable, which is what lets corporate check-ins become permanently uncountable | BUG-20 |
| `memberships.status` allows `"frozen"`, which no code sets or reads | BUG-32 |
| No indexes at all beyond the two created by `UNIQUE` | — |

### Why not change it anyway

**Every change worth making is a bug fix.** Add the unique constraint on `(class_id, user_id)`
and duplicate bookings stop being possible — that is fixing BUG-33, not restructuring. Give
`booked_at` real resolution and waitlist positions start working — that is fixing BUG-12. Add
`payments.company_id` and revenue reports change — that is fixing BUG-22.

The brief's other half is absolute: *"The app has to behave exactly the same when you're done."*
So a schema change that preserves behaviour is a schema change that achieves nothing, and one
that achieves something breaks the constraint.

**The characterization suite depends on it.** `tests/helpers/schema.sql` is a DDL snapshot of
the live database. Changing `schema.ts` without regenerating it makes every test run against a
schema the app no longer uses — the safety net starts lying.

**It is not where the difficulty is.** The brief asks for files broken up and repeated logic
consolidated. Neither needs a schema change. Spending the risk budget on the data model would
buy nothing for the actual deliverable.

### What would change this decision

If the task were *"fix the concurrency bugs"*, the schema is the first place to go — the
uniqueness constraints belong in the database, not in `select`-then-`insert` code. That is a
separate, deliberate piece of work with its own tests, and it should be done. Just not here.

## D-2 · Document defects rather than fix them

**Decision:** all 43 defects (plus 1 observation) in [`BUGS.md`](./BUGS.md) are preserved
exactly, and the test suite asserts the buggy behaviour on purpose.

### Reasoning

The brief names both paths as full credit:

> *"If you find something that looks wrong, you have two good options: fix it carefully, or write
> it up clearly and leave it alone. Either earns credit. Missing it doesn't."*

Documenting is the right half **for a behaviour-preserving refactor**, for one reason: the whole
exercise is proving that behaviour did not change. Fixing bugs in the same pass destroys the
signal. If a test goes red, "did I break something or did I fix something?" should never be an
open question — every red test must mean *broken*.

### The uncomfortable consequence, accepted

Some tests assert things that are plainly wrong, and they are written that way deliberately:

```ts
it("BUG-07: promotion charges without checking affordability, clamping at zero", ...)
it("BUG-37: returns the SAME booked count for every class regardless of reality", ...)
it("BUG-12: identical bookedAt values make everyone position 1", ...)
```

If a later refactor accidentally corrects one, that test fails and we find out **immediately**
rather than discovering it in production. That is the point — and it happened for real during
execution: a Module 5 test change accidentally loosened a role-check assertion, and a Module 7
edit briefly corrupted an unrelated query. Both were caught by this same discipline before they
reached a commit.

### What fixing would look like

Each defect in `BUGS.md` carries its root cause and file:line, so fixing is a separate task with
a known starting point. The order I would recommend: BUG-01 (schedule page unusable), BUG-37
(admin metric meaningless), BUG-02 (unreadable inputs), BUG-04 + BUG-03 (duplicate
memberships), then the waitlist family (BUG-12, BUG-07, BUG-08).

## D-3 · Do not merge the two booking engines

**Decision:** `corporate-bookings.ts` / `corporate-front-desk.ts` and `bookings.ts` /
`front-desk.ts` stay separate engines. Only *pure* shared pieces moved to `domain/`.

**This is the decision I expect to be challenged on**, because 325 lines that look like
copy-paste are exactly what *"pull repeated logic into one place instead of four"* points at.

### Why they cannot be merged

They are not the same code. Four behavioural differences:

**1. Different cancellation window.**
```ts
FREE_CANCELLATION_HOURS = 12            // personal
CORPORATE_FREE_CANCELLATION_HOURS = 24  // corporate
```

**2. No unlimited concept corporately.** A personal membership at `>= 999` is never decremented.
A company pool at 999 is decremented normally.

**3. Promotion behaves oppositely when funds are short:**
```ts
// bookings.ts — deduct and clamp; the member goes to zero
if (ms && !isUnlimited(ms.creditsRemaining)) {
  creditsRemaining: Math.max(0, ms.creditsRemaining - row.cls.creditCost)
}

// corporate-bookings.ts — refuse to overdraw; the member is promoted FREE
if (company && company.creditPoolBalance >= row.cls.creditCost) {
  creditPoolBalance: Math.max(0, company.creditPoolBalance - row.cls.creditCost)
}
```

**4. Check-ins are recorded differently.** The corporate path writes `bookingId: null` and drops
the `source`, so those rows can never be counted (BUG-20).

Merging means choosing one behaviour for each difference. Every choice changes the other engine.
That fails *"same inputs, same outputs, same errors, same edge cases"* directly.

### What is shared instead

The genuinely identical parts moved out: `hoursUntil` (byte-identical across all three files,
asserted by test), the capacity-comparison arithmetic, and — found mid-refactor while looking for
more duplication — the `isOwner || isStaff` authorization check from both `cancel` procedures,
now `isOwnerOrStaff` in `domain/authorization.ts`. The divergent parts stay put, each annotated
in the source with what differs and why.

### The test that guards this

```
tests/corporate.test.ts
  › KEY DIVERGENCE: promotion refuses to overdraw the pool, unlike the personal path
```

It asserts the pool is **not** charged when short and the member is promoted anyway. A naive
merge onto the personal implementation turns that test red.

### The honest trade-off

The codebase keeps ~300 lines of near-duplicate code, now split four ways
(`bookings.ts`/`front-desk.ts` vs `corporate-bookings.ts`/`corporate-front-desk.ts`) rather than
two. In a fixing engagement I would unify them behind one parameterised service and pick the
corporate behaviour as correct — the affordability check is obviously the better rule. Here,
"obviously better" is out of scope.

## D-4 · Keep pages where the App Router expects them

**Decision:** `src/app/` keeps its exact shape. Only page *internals* are thinned — one page,
the company detail page, actually was (Module 9); the other three large UI files considered were
declined, see [`REFACTOR.md`](./REFACTOR.md).

Colocating pages inside feature folders would either change every URL — a behaviour change
Section B forbids — or need re-export shims that add indirection while only pretending to be
colocation. Fuller reasoning in §3 above.

## D-5 · Router namespaces stay fixed while files move

**Decision:** the tRPC namespace is a public contract; the file layout is not.

`members.search` moved to `staff-directory.ts` but is still called as `trpc.members.search`.
Renaming the namespace would require touching every call site in the UI — which is exactly the
kind of wide, hard-to-review change that makes a behaviour claim unverifiable.

Where a file's name and its namespace differ, `routers/_app.ts` makes the mapping explicit in
one place, with a comment at each merge point saying which files feed which namespace and why.

**How the merge is actually done** turned out to be its own decision, made during Module 3 and
then reused for every later split: spreading two full `router()` instances together
(`router({ ...router(a), ...router(b) })`) compiles but produces a broken TypeScript union type,
causing cascading errors in unrelated files. The fix is to export **plain procedure objects**
from each split file (`export const memberProcedures = { profile, updateProfile }`, not a
`router(...)` call) and build the real `router()` exactly once, at the point they're merged in
`_app.ts`. This became the standard pattern for every subsequent split — `staff-directory.ts`,
`front-desk.ts`, `corporate-front-desk.ts`, and the three `admin/` files all follow it.

## D-6 · Three test layers, not one

**Decision:** the safety net is tRPC tests **plus** static inventory tests **plus** a manual
browser pass.

### Why one layer was not enough

The tRPC suite covers server behaviour — 369 tests at the start of the refactor, 372 by the end.
It is the primary net, but the four defects the user found by hand were **all invisible to it**:

| Defect | Why the tRPC suite cannot see it |
|---|---|
| BUG-01 schedule page never loads | React render loop; every request returns `200 OK` |
| BUG-02 unreadable inputs | CSS |
| BUG-35 dead CSS classes | CSS |
| BUG-38 navbar overflow | layout |

So `tests/static-inventory.test.ts` parses the source with the TypeScript compiler and pins the
**exact count and location** of each — two unstable query inputs, seven unreadable fields, three
undefined CSS classes, and (by the end of the refactor) 22 client components, up from 18 as
Module 9 added four.

### Why they are inventories, not assertions

A test asserting *"all inputs are readable"* would **fail today**. These pin the current state
so that a change to it — a fix or a new instance — is reported rather than silent. That is what
a characterization test is, applied to CSS instead of logic. The same file also grew a third
kind of assertion during execution: a **duplication inventory**, pinning where and how many times
a piece of logic is repeated, deliberately updated at Modules 1, 5 and 7 as each removed a
specific duplication — the one kind of test in this suite that is *expected* to change as the
refactor progresses, because it pins structure, not behaviour.

### Why a manual pass is still required

Nothing automated here verifies that a page *looks right*. The UI-thinning module (Module 9)
therefore got a browser pass before and after, and a further full pass across all 15 routes and
four roles was done once every module was complete, confirming no visual regression outside the
one page that changed.

**BUG-37 is the evidence for this decision.** I read `admin.ts` three times across two phases
and never saw it. It took loading the page, noticing a suspicious number, and dumping the
generated SQL. No amount of code reading would have found it.

## D-7 · A purpose-built fixture, not the app's seed

**Decision:** tests use a small hand-written fixture rather than `src/db/seed.ts`.

The app seed creates 791 bookings with values derived from array indices and modular arithmetic
(`(ci * 5) % (cls.capacity + 2)`). Asserting against that means asserting against a formula
nobody can read.

The fixture instead names every actor and every situation: a member with credits, one with
unlimited, one with none, one deactivated, one expired, one corporate; classes at `+48h`
(outside every window), `+6h` (inside the 12h window, outside the 4h one), `+2h` (inside both),
`-24h` (started), one cancelled, one full.

**One trap this exposed:** columns defaulting to SQL `CURRENT_TIMESTAMP` are filled by SQLite,
which ignores the faked JavaScript clock. Anywhere ordering matters — waitlist position,
promotion order — the fixture sets `bookedAt` explicitly. That same one-second resolution is the
cause of BUG-12.

## D-8 · Never commit automatically

**Decision:** I do not run `git commit`. Each green module was handed over for the user to
commit themselves.

`CLAUDE.md` says *"Never commit on your own, let me commit."* Step 7 of the brief says *"Commit
after each module passes."* The standing instruction wins; the conflict was raised and this is
the resolution. No commit was made at any point during this refactor.
