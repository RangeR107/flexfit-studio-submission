// All three functions under test call toLocale*("en-IN", ...) with no explicit
// timeZone option, so their output depends on the runtime's default timezone.
// Pinned here to a fixed zone so this file's assertions don't shift depending
// on which machine or CI runner executes it — that dependency is itself worth
// documenting, not hidden. Must be set before any Date/Intl call in this file;
// Node re-resolves process.env.TZ per call, but setting it up front keeps every
// assertion below unambiguous about which zone it was pinned against.
process.env.TZ = "Asia/Kolkata";

import { describe, expect, it } from "vitest";
import { formatMoney, formatDateTime, formatDate } from "@/lib/format";

// ---------------------------------------------------------------------------
// formatMoney
// ---------------------------------------------------------------------------

describe("formatMoney", () => {
  it("formats a normal amount", () => {
    expect(formatMoney(350000)).toBe("₹3,500");
  });

  it("formats zero", () => {
    expect(formatMoney(0)).toBe("₹0");
  });

  it("rounds fractional rupees — maximumFractionDigits: 0 drops paise entirely", () => {
    // 12350 cents = ₹123.50. Pins that the rounding goes UP at the halfway
    // point (round-half-away-from-zero), not down and not banker's rounding.
    expect(formatMoney(12350)).toBe("₹124");
  });

  it("groups digits the Indian way (lakh/crore) for a large amount", () => {
    // 123456789 cents = ₹12,34,567.89 → rounds to ₹12,34,568.
    // Indian grouping: last 3 digits, then groups of 2 — not the 3-3-3 grouping
    // "en-US" would produce (which would read "1,234,568").
    expect(formatMoney(123456789)).toBe("₹12,34,568");
  });
});

// ---------------------------------------------------------------------------
// formatDateTime
// ---------------------------------------------------------------------------

describe("formatDateTime", () => {
  it("formats a full ISO-8601 string with a Z suffix", () => {
    // classes.startsAt is written this way (see BUG-34). 09:00 UTC is a
    // genuine instant, correctly converted to this file's pinned Asia/Kolkata
    // zone (UTC+5:30) for display.
    expect(formatDateTime("2026-08-10T09:00:00.000Z")).toBe("Mon, 10 Aug, 2:30 pm");
  });

  it("formats a SQLite CURRENT_TIMESTAMP-style string with no Z", () => {
    expect(formatDateTime("2026-08-10 09:00:00")).toBe("Mon, 10 Aug, 9:00 am");
  });

  it("BUG-34: the two formats disagree about UTC for the identical wall-clock string", () => {
    // Both inputs above carry the literal digits "09:00:00" on 2026-08-10.
    // SQLite's CURRENT_TIMESTAMP writes UTC time with no offset marker, so
    // "2026-08-10 09:00:00" is meant to mean 09:00 UTC — the same instant as
    // "2026-08-10T09:00:00.000Z" above, which correctly displays as 2:30 pm
    // IST. But `new Date(...)` on a space-separated, non-ISO string is
    // implementation-defined, and V8 parses it as LOCAL wall-clock time
    // rather than UTC. So the SQLite-sourced string renders as if it were
    // already local ("9:00 am" — no conversion applied) while the ISO string
    // five and a half hours earlier in UTC renders correctly shifted forward
    // to "2:30 pm". Same intended instant, two different displayed times,
    // purely because of which column format supplied the string. This is the
    // BUG-34 divergence made concrete: "Comparisons are string comparisons
    // and work only because each currently pairs like with like" — rendering
    // is where that stops being true, because both formats end up flowing
    // through the same formatDateTime().
    const fromIso = formatDateTime("2026-08-10T09:00:00.000Z");
    const fromSqlite = formatDateTime("2026-08-10 09:00:00");
    expect(fromIso).not.toBe(fromSqlite);
    expect(fromIso).toBe("Mon, 10 Aug, 2:30 pm");
    expect(fromSqlite).toBe("Mon, 10 Aug, 9:00 am");
  });
});

// ---------------------------------------------------------------------------
// formatDate
// ---------------------------------------------------------------------------

describe("formatDate", () => {
  it("formats a full ISO-8601 string", () => {
    expect(formatDate("2026-08-10T09:00:00.000Z")).toBe("10 Aug 2026");
  });

  it("formats a date-only YYYY-MM-DD string", () => {
    // Date-only strings ARE full ISO 8601 (unlike the space-separated
    // datetime case above) and are spec-mandated to parse as UTC midnight.
    // Under this file's pinned Asia/Kolkata zone (UTC+5:30, always positive)
    // that lands at 05:30 local on the same calendar day, so it happens to
    // agree with the ISO case above. That agreement is timezone-dependent,
    // not guaranteed: a negative-offset zone (e.g. US Eastern) would roll
    // UTC midnight back to the previous local day, making this disagree the
    // same way formatDateTime's two cases do above. Pinned here specifically
    // under Asia/Kolkata because that's what this app runs under in practice.
    expect(formatDate("2026-08-10")).toBe("10 Aug 2026");
  });
});
