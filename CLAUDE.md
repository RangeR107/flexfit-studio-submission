# Working agreement

This is the working agreement the refactor in this repo was executed under, written before any
code moved. It's kept in the repo so the process claims in `documents/REFACTOR.md` — phased work,
never adjusting a test to match new output, no unapproved commits — can be checked against the
actual rules that produced them, not just taken on faith.

This is a behavior-preserving refactor for a hiring assessment.

## Hard rules
- Behavior must not change. Same inputs, same outputs, same errors, same edge cases.
- Bugs are documented in documents/BUGS.md, never fixed. Do not "improve" logic that
  looks wrong — flag it to me instead.
- Database schema stays as-is unless I explicitly approve a change.
- Stay in TypeScript.
- Never commit on your own, let me commit.

## Process
- Work in phases. Never move to the next phase without my go-ahead.
- Never refactor without an approved plan in documents/REFACTOR_PLAN.md.
- Run the full test suite after every module. Commit only when green.
- If a test fails after a refactor, stop and show me — never adjust the test to match
  the new output.

## Communication
- Explain stack-specific terms (tRPC, Drizzle, Zod, App Router) when they come up.
- I'm learning this codebase as we go, so favor clarity over brevity in explanations.