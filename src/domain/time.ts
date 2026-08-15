/**
 * Hours from now until an ISO timestamp. Negative once the moment has passed.
 *
 * Was defined identically three times — in bookings.ts, reschedules.ts and
 * corporate-bookings.ts — verified byte-for-byte identical before being moved
 * here. See documents/ARCHITECTURE.md (§6).
 */
export function hoursUntil(iso: string, now = new Date()): number {
  return (new Date(iso).getTime() - now.getTime()) / 36e5;
}
