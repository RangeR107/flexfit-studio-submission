import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import type { Context } from "./context";

const t = initTRPC.context<Context>().create({ transformer: superjson });

export const router = t.router;
export const publicProcedure = t.procedure;

export const protectedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in required." });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const staffProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (ctx.user.role !== "admin" && ctx.user.role !== "trainer") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Staff only." });
  }
  return next({ ctx });
});

export const adminProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Admins only." });
  }
  return next({ ctx });
});

/**
 * Trainer only — deliberately NOT the same as staffProcedure, which also
 * admits admins. Replaces four identical hand-written checks in trainers.ts.
 * checkAvailability's own check (trainer OR admin, "Staff only.") is
 * different and stays where it is — do not point it at this gate.
 *
 * Exported standalone (not just baked into trainerProcedure below) so
 * mutations that take input can apply it AFTER `.input()` — see
 * trainerOnly's usage in trainers.ts for why that order matters.
 *
 * The `!ctx.user` guard below is unreachable at runtime: this middleware is
 * only ever attached after protectedProcedure, which already throws
 * UNAUTHORIZED when ctx.user is null. It's here because a standalone
 * t.middleware is typed against the base Context, not the narrowed
 * post-protectedProcedure one, so TypeScript sees ctx.user as possibly null.
 */
export const trainerOnly = t.middleware(({ ctx, next }) => {
  if (!ctx.user || ctx.user.role !== "trainer") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only trainers can access this." });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const trainerProcedure = protectedProcedure.use(trainerOnly);
