/**
 * A membership carrying this many (or more) credits is treated as unlimited
 * and never decremented. Not a real flag — the literal number is the
 * convention throughout this codebase.
 *
 * Was declared once but compared against inline in five places, including two
 * UI files that hardcoded the raw number. See documents/BUGS.md.
 */
export const UNLIMITED_CREDITS = 999;

export function isUnlimited(creditsRemaining: number): boolean {
  return creditsRemaining >= UNLIMITED_CREDITS;
}
