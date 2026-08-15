import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

/**
 * Inventory tests for defects that live in the client, where no tRPC test can
 * reach: render loops, CSS, and the client/server boundary.
 *
 * These are NOT correctness assertions. The app is currently broken in each of
 * these ways, and asserting "all inputs are readable" would fail today. Instead
 * each test pins the CURRENT count and location. If a refactor changes one —
 * accidentally fixing it, or adding another — the test goes red and we decide
 * whether that was intended.
 *
 * Parsing uses the TypeScript compiler, which is already a dependency, rather
 * than regex, so results survive reformatting.
 */

const SRC = resolve(__dirname, "../src");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(full)) out.push(full);
  }
  return out;
}

const FILES = walk(SRC).sort();

function parse(file: string) {
  return ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

function rel(file: string) {
  return relative(resolve(__dirname, ".."), file);
}

function eachNode(sf: ts.SourceFile, visit: (n: ts.Node) => void) {
  const walkNode = (n: ts.Node) => {
    visit(n);
    ts.forEachChild(n, walkNode);
  };
  walkNode(sf);
}

// ---------------------------------------------------------------------------
// BUG-01 — unstable useQuery inputs cause infinite render loops
// ---------------------------------------------------------------------------

describe("BUG-01 — unstable query inputs", () => {
  /**
   * Finds `...useQuery({ ... new Date() ... })` — an input object built fresh on
   * every render. React Query keys its cache on that object, so a new value each
   * render means a permanent cache miss and an unbounded fetch loop.
   */
  function findUnstableQueryInputs() {
    const hits: string[] = [];

    for (const file of FILES) {
      const sf = parse(file);
      eachNode(sf, (node) => {
        if (!ts.isCallExpression(node)) return;
        const callee = node.expression.getText(sf);
        if (!callee.endsWith("useQuery")) return;

        const firstArg = node.arguments[0];
        if (!firstArg || !ts.isObjectLiteralExpression(firstArg)) return;

        // Does the input literal construct anything fresh per render?
        let unstable = false;
        eachNode(firstArg as unknown as ts.SourceFile, (inner) => {
          if (ts.isNewExpression(inner) && inner.expression.getText(sf) === "Date") unstable = true;
          if (ts.isCallExpression(inner) && /Date\.now|Math\.random/.test(inner.expression.getText(sf)))
            unstable = true;
        });

        if (unstable) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`${rel(file)}:${line + 1}`);
        }
      });
    }
    return hits.sort();
  }

  it("has exactly the two known call sites", () => {
    expect(findUnstableQueryInputs()).toEqual([
      "src/app/schedule/page.tsx:9",
      "src/components/reschedule-modal.tsx:30",
    ]);
  });
});

// ---------------------------------------------------------------------------
// BUG-02 — inputs with neither a background nor a text colour
// ---------------------------------------------------------------------------

describe("BUG-02 — unreadable form inputs", () => {
  /**
   * An <input>/<textarea> is readable if it either uses the shared `.input`
   * class (which sets background AND color) or sets both itself. Anything else
   * inherits near-white text from the dark theme onto the browser's default
   * white background — measured at 1.23:1 contrast.
   */
  function findUnreadableInputs() {
    const hits: string[] = [];

    for (const file of FILES) {
      const sf = parse(file);
      eachNode(sf, (node) => {
        if (!ts.isJsxSelfClosingElement(node) && !ts.isJsxOpeningElement(node)) return;
        const tag = node.tagName.getText(sf);
        if (tag !== "input" && tag !== "textarea") return;

        const attrText = node.attributes.getText(sf);
        const usesSharedClass = /className\s*=\s*"[^"]*\binput\b[^"]*"/.test(attrText);
        const setsBackground = /background(Color)?\s*:/.test(attrText);
        const setsColor = /(^|[^-\w])color\s*:/.test(attrText);

        if (!usesSharedClass && !(setsBackground && setsColor)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`${rel(file)}:${line + 1}`);
        }
      });
    }
    return hits.sort();
  }

  it("has exactly the seven known unreadable fields — same seven, relocated by Module 9", () => {
    const hits = findUnreadableInputs();
    expect(hits).toHaveLength(7); // count is what matters: unchanged by the split

    // Module 9 split admin/companies/[id]/page.tsx into components. Its two
    // unreadable inputs (top-up amount, member search) moved with the code
    // that contains them, landing in two different new files — so this is
    // now 4 files, not 3, though still 7 fields total.
    const byFile = new Set(hits.map((h) => h.split(":")[0]));
    expect([...byFile].sort()).toEqual([
      "src/app/admin/announcements/page.tsx",
      "src/app/admin/companies/page.tsx",
      "src/components/company/add-member-form.tsx",
      "src/components/company/top-up-form.tsx",
    ]);
  });

  it("the login page is the only one using the shared .input class", () => {
    const users = FILES.filter((f) => /className="input"/.test(readFileSync(f, "utf8")));
    expect(users.map(rel)).toEqual(["src/app/login/page.tsx"]);
  });
});

// ---------------------------------------------------------------------------
// BUG-35 — className values that match no CSS rule
// ---------------------------------------------------------------------------

describe("BUG-35 — dead CSS classes", () => {
  const CSS = readFileSync(resolve(SRC, "app/globals.css"), "utf8");

  it("btn-sm, btn-outline and btn-danger are used but defined nowhere", () => {
    for (const cls of ["btn-sm", "btn-outline", "btn-danger"]) {
      expect(CSS).not.toContain(`.${cls}`);

      const usedIn = FILES.filter((f) =>
        new RegExp(`\\b${cls}\\b`).test(readFileSync(f, "utf8")),
      );
      expect(usedIn.length).toBeGreaterThan(0); // referenced despite not existing
    }
  });

  it("the destructive Deactivate button is styled with a class that does not exist", () => {
    const detail = readFileSync(resolve(SRC, "app/admin/companies/[id]/page.tsx"), "utf8");
    expect(detail).toContain("btn btn-danger btn-sm");
    expect(CSS).not.toContain(".btn-danger");
  });

  it("classes that ARE defined stay defined", () => {
    for (const cls of ["btn", "btn-primary", "panel", "input", "muted"]) {
      expect(CSS).toContain(`.${cls}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Client/server boundary
// ---------------------------------------------------------------------------

describe("client/server boundary", () => {
  function clientFiles() {
    return FILES.filter((f) => /^["']use client["']/m.test(readFileSync(f, "utf8"))).map(rel);
  }

  it("every page and component is a client component", () => {
    // The App Router's server rendering is unused. A refactor that converts a
    // page to a server component is a behaviour change, not a tidy-up.
    // 15 pages + 2 original components + src/lib/trpc.ts (the tRPC react
    // client) + 4 new components from Module 9's split of the company
    // detail page (top-up-form, add-member-form, members-list,
    // recent-bookings) = 22.
    const files = clientFiles();
    expect(files).toHaveLength(22);
    expect(files).toContain("src/lib/trpc.ts");
    expect(
      files
        .filter((f) => f !== "src/lib/trpc.ts")
        .every((f) => f.startsWith("src/app/") || f.startsWith("src/components/")),
    ).toBe(true);
  });

  it("no router imports the LIVE database directly — all access is via ctx.db", () => {
    // This is what makes the test harness able to isolate the database.
    // A `import type` of @/db is fine — it's erased at compile time, never
    // touches the runtime singleton, and exists purely so a helper function
    // (like reschedule-policy.ts's checkReschedule) can type its `db`
    // parameter the same way ctx.db is shaped. Only a runtime import would
    // defeat the harness's isolation, so that's the only thing this checks.
    const routers = FILES.filter((f) => f.includes("server/routers"));
    for (const file of routers) {
      const src = readFileSync(file, "utf8");
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+["']@\/db["'];?$/m);
    }
  });

  it("there is no middleware.ts — route protection is per-procedure only", () => {
    expect(FILES.map(rel)).not.toContain("src/middleware.ts");
  });
});

// ---------------------------------------------------------------------------
// Duplication inventory — the refactor targets
// ---------------------------------------------------------------------------

describe("duplication inventory (post-Module-1 consolidation)", () => {
  it("hoursUntil is now defined exactly once, in domain/time.ts", () => {
    const defs = FILES.filter((f) => /function hoursUntil\(/.test(readFileSync(f, "utf8")));
    expect(defs.map(rel)).toEqual(["src/domain/time.ts"]);

    // bookings.ts and corporate-bookings.ts still call it directly.
    for (const f of ["server/routers/bookings.ts", "server/routers/corporate-bookings.ts"]) {
      const src = readFileSync(resolve(SRC, f), "utf8");
      expect(src).toContain('import { hoursUntil } from "@/domain/time"');
      expect(src).not.toMatch(/function hoursUntil\(/);
    }

    // reschedules.ts no longer calls it at all as of Module 7 — the two
    // former inline gates that used it are now inside checkReschedule, in
    // reschedule-policy.ts, which imports it instead.
    const reschedules = readFileSync(resolve(SRC, "server/routers/reschedules.ts"), "utf8");
    expect(reschedules).not.toContain("hoursUntil");

    const policy = readFileSync(resolve(SRC, "server/routers/reschedule-policy.ts"), "utf8");
    expect(policy).toContain('import { hoursUntil } from "@/domain/time"');
  });

  it("activeMembershipFor is now defined exactly once, in domain/memberships.ts", () => {
    const defs = FILES.filter((f) => /async function activeMembershipFor\(/.test(readFileSync(f, "utf8")));
    expect(defs.map(rel)).toEqual(["src/domain/memberships.ts"]);

    // Only bookings.ts calls it — reschedules.ts defined it but never called
    // it (a second, previously-undocumented instance of dead code alongside
    // BUG-16's unused variable), so it has nothing to import.
    const bookings = readFileSync(resolve(SRC, "server/routers/bookings.ts"), "utf8");
    expect(bookings).toContain('import { activeMembershipFor } from "@/domain/memberships"');

    const reschedules = readFileSync(resolve(SRC, "server/routers/reschedules.ts"), "utf8");
    expect(reschedules).not.toContain("activeMembershipFor");
  });

  it("the isOwner/isStaff authorization check is now shared, not duplicated", () => {
    // Found during the Module 1 audit: byte-identical in bookings.ts and
    // corporate-bookings.ts, in both "cancel" procedures. Not caught by the
    // original duplication sweep because it isn't a standalone function.
    for (const f of ["server/routers/bookings.ts", "server/routers/corporate-bookings.ts"]) {
      const src = readFileSync(resolve(SRC, f), "utf8");
      expect(src).toContain('import { isOwnerOrStaff } from "@/domain/authorization"');
      expect(src).not.toContain("const isOwner = ");
      expect(src).not.toContain("const isStaff = ");
    }
  });

  it("the three policy windows now live in one file, and still differ", () => {
    const policy = readFileSync(resolve(SRC, "domain/policy.ts"), "utf8");

    expect(policy).toContain("FREE_CANCELLATION_HOURS = 12");
    expect(policy).toContain("FREE_RESCHEDULE_HOURS = 4");
    expect(policy).toContain("CORPORATE_FREE_CANCELLATION_HOURS = 24");

    // The three router files no longer declare their own copy.
    for (const f of [
      "server/routers/bookings.ts",
      "server/routers/reschedules.ts",
      "server/routers/corporate-bookings.ts",
    ]) {
      const src = readFileSync(resolve(SRC, f), "utf8");
      expect(src).not.toMatch(/export const \w+_HOURS = \d/);
    }
  });

  it("Module 5: the four identical trainer checks are now one shared gate", () => {
    const src = readFileSync(resolve(SRC, "server/routers/trainers.ts"), "utf8");

    // upcomingClasses and availability take no input, so trainerProcedure
    // (protectedProcedure + trainerOnly, pre-composed) is used directly.
    expect(src.match(/: trainerProcedure/g)).toHaveLength(2);

    // setAvailability and removeAvailability take input, so trainerOnly is
    // applied separately, AFTER .input() — a fix for a real bug found post-
    // Module-5: attaching the role check via trainerProcedure put it before
    // input validation in the chain, so a non-trainer sending an out-of-range
    // dayOfWeek got FORBIDDEN instead of the original code's BAD_REQUEST.
    // Order in the chain is the behaviour here, so assert it, not just
    // presence — .input( must appear before .use(trainerOnly) for both.
    for (const proc of ["setAvailability", "removeAvailability"]) {
      const block = src.match(new RegExp(`${proc}: protectedProcedure[\\s\\S]*?\\.mutation\\(`))?.[0];
      expect(block, `${proc} should start from protectedProcedure`).toBeTruthy();
      expect(block!.indexOf(".input(")).toBeGreaterThan(-1);
      expect(block!.indexOf(".use(trainerOnly)")).toBeGreaterThan(block!.indexOf(".input("));
    }

    // checkAvailability is deliberately untouched — different rule (trainer
    // OR admin), different message ("Staff only."), stays protectedProcedure
    // with its own inline compound check. Merging it into trainerProcedure
    // would lock admins out of something they can do today. Its check is the
    // ONLY remaining occurrence of the "trainer" comparison — both halves of
    // its `!== "trainer" && !== "admin"` condition, exactly once each.
    expect(src).toContain("checkAvailability: protectedProcedure");
    expect(src.match(/ctx\.user\.role !== "trainer"/g)).toHaveLength(1);
    expect(src.match(/ctx\.user\.role !== "admin"/g)).toHaveLength(1);
    expect(src).toContain('message: "Staff only."');
  });

  it("trainerProcedure rejects admins, unlike staffProcedure", () => {
    // The reason a shared gate couldn't just be staffProcedure: verified
    // directly against the gate definitions, not just trainers.ts's usage.
    // The check itself lives in the standalone trainerOnly middleware (not
    // inlined into trainerProcedure) precisely so it can also be applied
    // after .input() for the two mutations above.
    const src = readFileSync(resolve(SRC, "server/trpc/procedures.ts"), "utf8");
    const gate = src.match(/trainerOnly = t\.middleware\([\s\S]*?\n\}\);/)![0];

    expect(gate).toContain('ctx.user.role !== "trainer"');
    expect(gate).toContain('message: "Only trainers can access this."');
    expect(gate).not.toContain('"admin"');

    expect(src).toContain("export const trainerProcedure = protectedProcedure.use(trainerOnly);");
  });

  it("BUG-16: reschedules.ts still fetches a membership it never uses", () => {
    // Survives Module 7's extraction unchanged — it's a separate finding from
    // the dead activeMembershipFor function (Module 1) and from the ten gates
    // extracted into reschedule-policy.ts. Still sits inside `reschedule`,
    // just after the checkReschedule() call now instead of after ten inline
    // ifs. Documented, not fixed.
    const src = readFileSync(resolve(SRC, "server/routers/reschedules.ts"), "utf8");

    expect(src).toContain("const membership = originalBooking.membershipId");
    expect(src.match(/\bmembership\b/g)).toHaveLength(2);
  });

  it("Module 7: reschedule and validateReschedule no longer duplicate the ten gates", () => {
    const reschedules = readFileSync(resolve(SRC, "server/routers/reschedules.ts"), "utf8");
    const policy = readFileSync(resolve(SRC, "server/routers/reschedule-policy.ts"), "utf8");

    // Both procedures now call the one shared function instead of running
    // their own copy of the checks.
    expect(reschedules.match(/checkReschedule\(/g)).toHaveLength(2);

    // Each of the ten distinct messages exists exactly once across the
    // router + policy files combined — previously each existed twice (thrown
    // in `reschedule`, returned in `validateReschedule`).
    const combined = reschedules + policy;
    const messages = [
      "Booking not found.",
      "You cannot reschedule this booking.",
      "This booking is no longer active.",
      "Target class not found.",
      "You can only reschedule to a class with the same name.",
      "You are already booked for this class.",
      "This class has already started.",
      "This class has been cancelled.",
      "You already have an active booking for this class.",
    ];
    for (const msg of messages) {
      expect(combined.match(new RegExp(msg.replace(/[.]/g, "\\$&"), "g"))).toHaveLength(1);
    }
    // The tenth message carries the policy constant, so it's checked by
    // structure rather than literal text.
    expect(policy.match(/hours before the class starts\./g)).toHaveLength(1);
  });

  it("the 999 unlimited convention is now centralised in domain/credits.ts", () => {
    const credits = readFileSync(resolve(SRC, "domain/credits.ts"), "utf8");
    expect(credits).toContain("UNLIMITED_CREDITS = 999");

    // No application code hardcodes the raw number any more — every former
    // call site (bookings.ts x3, dashboard/page.tsx, plans/page.tsx) now
    // calls isUnlimited() instead. db/seed.ts is excluded: it legitimately
    // inserts 999 as sample DATA for "Unlimited" plans, which is not the
    // duplicated-business-logic problem this test guards against, and
    // seed.ts is out of scope for this refactor (see documents/REFACTOR.md).
    const others = FILES.filter(
      (f) => rel(f) !== "src/domain/credits.ts" && rel(f) !== "src/db/seed.ts",
    );
    for (const f of others) {
      expect(readFileSync(f, "utf8")).not.toContain("999");
    }
  });
});
