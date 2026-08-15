# Refactor plan

This is the plan as it stood **before any code moved** — the nine modules as they were scoped,
the rule that decided what belonged in scope, and the definition of done each module was checked
against. It is kept as written, not touched up to match what actually happened.

**What actually happened, module by module, is in [`REFACTOR.md`](./REFACTOR.md).** That document
is the retrospective — this one is the plan it was checked against. Where the two disagree, see
["How execution diverged from this plan"](#how-execution-diverged-from-this-plan) at the bottom.
For the reasoning behind the target structure, see [`ARCHITECTURE.md`](./ARCHITECTURE.md).

---

## Ground rules

1. **Structural change only.** Move code, rename, extract, split. Never alter what the code does.
2. **The characterization suite is the contract.** All 369 tests green before a module starts and
   after it finishes. A red test means behaviour changed — stop, show the diff, do not touch the
   test.
3. **One module at a time**, each ending at a green suite and a stopping point for review.
4. **No commits.** Each green module is handed over with its diff; the user commits.
5. **If consolidating would change behaviour, don't.** Document it instead.

---

## The necessity rule

A refactor earns a place in this plan only if at least one of these is true, and provable —
not "it's technically two jobs" or "it would probably help later":

1. **The duplicated code is byte-identical.** A future fix to one copy silently fails to reach
   the others. Not a judgment call — a `diff` either agrees or it doesn't.
2. **The file mixes permission levels, and mixing has already caused a real mistake** — a
   procedure landed in the wrong place, or the same wrong-permission mistake has already
   happened elsewhere in this codebase.
3. **The file's size or lack of structure has already let a real bug hide in it** — not
   hypothetically, demonstrably.
4. **The file holds multiple genuinely independent, stateful features with zero existing
   separation**, at a size where that's a real practical burden.

This is the standard every module below was checked against before it was scoped in. It's also
the standard everything scoped *out* was checked against — the declined candidates and their
reasoning are recorded alongside the modules that were kept, in
[`REFACTOR.md`](./REFACTOR.md#3-skipped-refactors).

---

## The nine modules, as scoped

Ordered by **risk, ascending** — pure moves with the strongest test coverage first; UI last,
because the suite covers it least.

| # | Module | What it does | Necessity rule | Risk |
|---|---|---|---|---|
| 1 | `domain/` extraction | Pull `hoursUntil`, `activeMembershipFor`, `UNLIMITED_CREDITS`/`isUnlimited`, and the three policy windows into one framework-free layer. | Rule 1 — all proven byte-identical duplicates. | Lowest |
| 2 | `server/trpc.ts` split | Split context creation from the four authorisation gates — the brief's own named example of a file doing two jobs. | Rule 3 (see below) | Low |
| 3 | `members.ts` split | Self-service procedures vs. staff administration procedures — different audiences sharing one file. | Rule 2 | Medium |
| 4 | `admin.ts` split | One file serving three unrelated pages' worth of reporting (`/admin`, `/admin/reports`, `/admin/attendance`). | Rule 2/3 — this is the file BUG-37 hid in. | Medium |
| 5 | `trainerProcedure` | Replace four identical hand-written role checks with one gate. | Rule 1 — four identical copies. | Medium |
| 6 | `bookings.ts` split | The largest, highest-risk file: member self-service mixed with front-desk staff tools. | Rule 2 — `waitlisted` had already drifted to the wrong place in the file once. | Highest |
| 7 | `reschedules.ts` dedup | `reschedule` and `validateReschedule` reproduce the same ten-gate check independently, ~120 duplicated lines. | Rule 1 (logic proven identical) + Rule 3 (BUG-18's drift risk). | High |
| 8 | `corporate-bookings.ts` split | Same audience split as Module 6, applied to the corporate engine. | Rule 2, provisionally — see divergence note below. | Medium |
| 9 | Company detail page split | One 255-line page component holding four independent, stateful features (balance display + top-up, member count + add-member, members list, bookings list). | Rule 4. | High — least covered by the suite |

**Module 2's justification is the weakest on paper** — `trpc.ts` is only 58 lines, smaller than
every other file split in this plan, and nothing had observably gone wrong from the two concerns
sharing it. It's scoped in anyway because it's the brief's own worked example of the pattern
being asked for, and every other module depends on knowing where the gates live. Flagged here
because a plan that only shows its strongest cases isn't an honest plan.

Modules not making this list — including two more (the `trpc.ts` split's twin risk-profile and a
full corporate-engine merge) considered and rejected — are recorded with reasoning in
[`REFACTOR.md`](./REFACTOR.md#3-skipped-refactors), not silently dropped.

---

## Landmines

Two places where "tidying" the code changes what it returns:

1. **`admin.classUtilisation` must never gain a join.** BUG-37 exists *because* the query has no
   join — Drizzle only qualifies column names inside a correlated subquery when a join forces it
   to. Adding one "fixes" the numbers, which is a behaviour change.
2. **`classes.list` must never lose its `leftJoin`.** The mirror image — that join is why its
   counts are correct.

Both are pinned by tests specifically so a well-intentioned drive-by cleanup trips a red test
before it ships.

---

## Definition of done

- All nine modules complete, full suite green
- `npx tsc --noEmit` clean
- `git diff` on `db/schema.ts` empty
- A manual browser pass over all 15 routes across all four roles, matching pre-refactor behaviour
- `ARCHITECTURE.md` reflects what was actually built, including anything that changed during
  execution
- Every deviation from this plan recorded, not silently absorbed

---

## How execution diverged from this plan

Per the definition of done above, this section exists on purpose. Full detail is in
[`REFACTOR.md`](./REFACTOR.md); the headline divergences:

**The target tree was flatter than planned.** This plan (and the early draft of
`ARCHITECTURE.md`) sketched a nested `server/modules/<domain>/{router.ts, service.ts}` tree — one
folder and a two-file shape per domain, uniformly. What got built is a flat `server/routers/*.ts`
(matching the original layout) with a subfolder only where one was already needed for a reason
(`admin/`, one file per consuming page) and a second file only where the logic justified it
(`reschedule-policy.ts`). Most domains had no logic worth separating from their procedure
definitions, and forcing `notifications.ts` (four thin procedures) into its own folder with an
empty `service.ts` would have added structure the code didn't ask for — the same "don't add
structure beyond what a file's jobs require" standard this plan applies everywhere else, applied
to the plan's own aspirational tree.

**The router-merge mechanism wasn't decided until Module 3.** This plan didn't specify how a
split file's procedures would be reassembled into one public namespace. Spreading two full
`router()` instances together compiles but silently breaks TypeScript's generated union type —
found during Module 3, fixed by exporting plain procedure objects and building the real router
once at the assembly point. Every later split reused that pattern from the start.

**Two modules were downgraded, then reinstated.** Module 2 (`trpc.ts` split) and Module 8
(`corporate-bookings.ts` split) were both re-evaluated against the necessity rule mid-execution,
found to not clearly clear it on their own merits, and downgraded to "documented, not required."
Both were reinstated on final scope review — full reasoning for each in
[`REFACTOR.md`](./REFACTOR.md).

**A fourth domain helper was found and added that this plan didn't list.** `isOwnerOrStaff`
(`domain/authorization.ts`) — an identical 3-line ownership check duplicated in both
`bookings.cancel` and `corporateBookings.cancel` — surfaced while executing Module 1 and was
folded into that module's domain extraction rather than left duplicated, on the same Rule 1 basis
as everything else there.

None of these change what Module 1–9 accomplish. They change *how* — which is exactly the kind of
gap between a plan and its execution that's worth being visible about rather than quietly editing
the plan after the fact to look like it predicted its own outcome.
