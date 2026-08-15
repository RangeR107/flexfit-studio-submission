import type { User } from "@/db/schema";

/**
 * Was defined identically in bookings.ts and corporate-bookings.ts (both
 * "cancel" procedures) — verified byte-for-byte identical before being moved
 * here. Kept framework-free: this returns a boolean rather than throwing, so
 * it carries no dependency on tRPC. Callers keep their own TRPCError, since
 * the error code and message differ from every other authorization check in
 * the app and shouldn't be forced into a shared shape.
 */
export function isOwnerOrStaff(user: User, ownerUserId: number): boolean {
  const isOwner = ownerUserId === user.id;
  const isStaff = user.role === "admin" || user.role === "trainer";
  return isOwner || isStaff;
}
