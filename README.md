# FlexFit Studio

Class booking and membership management for a single gym site. Members book classes, buy memberships and spend class credits. Staff run the front desk, manage trainers and pull reports. Companies buy credit pools their employees book against.

## What changed in this refactor

This codebase went through a behaviour-preserving refactor — same inputs, same outputs, same errors, same edge cases, verified by a 383-test characterization suite before, during, and after. The full account is in `documents/`, five files, one job each:

| Document | What's in it |
| --- | --- |
| `documents/BEHAVIOUR.md` | The full specification of what the app does today — every procedure's access level, inputs, outputs, and error messages. The contract the refactor was not allowed to break. |
| `documents/BUGS.md` | 43 verified defects, each reproduced before being written up and pinned by a test that fails if it's ever accidentally fixed. Documented, not fixed — see `CLAUDE.md`. |
| `documents/ARCHITECTURE.md` | Why the code is laid out the way it is now, including the alternative structures that were considered and rejected, and why. |
| `documents/REFACTOR.md` | What was actually done, module by module, with reasoning — plus everything that was considered and deliberately *not* done. |
| `documents/REFACTOR_PLAN.md` | The plan as it was scoped before any code moved, and a section on where execution ended up diverging from it. |

`CLAUDE.md` at the repo root is the working agreement the refactor was executed under.

## Tests

```bash
pnpm test
```

383 tests: tRPC procedures exercised directly against an in-memory database (no HTTP, no dev server), plus a static-inventory pass pinning the handful of client-side defects — a render loop, unreadable form fields, dead CSS classes — that no server-side test can reach.

## Verifying behaviour was preserved

The claim above is checkable, not just asserted. This reproduces the test suite against the code as it stood *before* the refactor (`c33f54c`) and confirms the same behavioural tests pass against both:

```bash
git worktree add /tmp/orig c33f54c
cp -R tests vitest.config.ts /tmp/orig/ && cd /tmp/orig
ln -s <absolute path to this repo>/node_modules node_modules
sed -i '' 's|@/server/trpc/context|@/server/trpc|' tests/helpers/caller.ts
rm tests/static-inventory.test.ts    # asserts post-refactor structure
npx vitest run                       # 365/365 behavioural tests pass
```

Two patches are needed, and neither is cheating:

- The `sed` fixes an **import path**, not a test. `tests/helpers/caller.ts` imports its `Context` type from `@/server/trpc/context` — a file the refactor created by splitting the original `@/server/trpc.ts` in two. At `c33f54c` the same exports live in the single original file, so the test harness needs to look there instead. No assertion changes.
- `static-inventory.test.ts` is deleted because it asserts **post-refactor file structure** — it counts split files, checks a gate is defined a particular way — so by definition it cannot run against code that predates the split it's inspecting. The other eleven test files are pure behaviour: call a procedure, check what comes back.

Clean up afterwards:

```bash
git worktree remove --force /tmp/orig && git worktree prune
```

## Requirements

Node 20 or newer, and pnpm. If you don't have pnpm:

```bash
npm install -g pnpm
```

The database is SQLite and lives in a file. There's no server to install and no account to create.

## Getting set up

```bash
pnpm install
pnpm db:push
pnpm db:seed
pnpm dev
```

That gets you a populated studio at http://localhost:3000 with a couple of weeks of classes either side of today.

`db:push` creates `flexfit.db` and applies the schema. `db:seed` fills it with sample members, plans, classes and bookings.

## Signing in

| Role    | Email                  | Password   |
| ------- | ---------------------- | ---------- |
| Admin   | admin@flexfit.test     | admin123   |
| Trainer | arjun@flexfit.test     | trainer123 |
| Member  | rahul.k@example.com    | member123  |

Every seeded member uses `member123`. The other member emails are in `src/db/seed.ts`.

## Commands

| Command         | What it does                                      |
| --------------- | ------------------------------------------------- |
| `pnpm dev`      | Development server on port 3000                    |
| `pnpm test`     | The 383-test characterization suite                |
| `pnpm build`    | Production build                                   |
| `pnpm db:push`  | Apply the schema in `src/db/schema.ts`             |
| `pnpm db:seed`  | Wipe the data and reseed                           |
| `pnpm db:reset` | Delete the database file, then push and seed again |

`db:reset` is the one you want when the data gets into a state you don't like. It's destructive and it's meant to be.

## Two things that will waste your time

Don't run `pnpm build` while `pnpm dev` is running. The build writes over the directory the dev server is using and the app starts throwing `MODULE_NOT_FOUND`. Nothing is actually broken. Stop the dev server, delete `.next`, start it again. If you want to typecheck while the server is up, use `npx tsc --noEmit` instead.

If you're changing anything in `src/db/schema.ts`, run `pnpm db:push` afterwards or the app and the database will disagree with each other in confusing ways.

## Layout

```
src/
  app/          routes and pages
  components/   shared components
  db/           schema, client, seed data
  lib/          helpers
  server/       tRPC routers
documents/      the refactor record — see "What changed in this refactor" above
tests/          the characterization suite — see "Tests" above
```
