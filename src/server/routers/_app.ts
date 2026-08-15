import { router } from "../trpc/procedures";
import { authRouter } from "./auth";
import { memberProcedures } from "./members";
import { staffDirectoryProcedures } from "./staff-directory";
import { plansRouter } from "./plans";
import { classesRouter } from "./classes";
import { memberBookingProcedures } from "./bookings";
import { frontDeskProcedures } from "./front-desk";
import { paymentsRouter } from "./payments";
import { dashboardProcedures } from "./admin/dashboard";
import { revenueProcedures } from "./admin/revenue";
import { attendanceProcedures } from "./admin/attendance";
import { notificationsRouter } from "./notifications";
import { trainersRouter } from "./trainers";
import { memberCorporateBookingProcedures } from "./corporate-bookings";
import { corporateFrontDeskProcedures } from "./corporate-front-desk";
import { adminCompaniesRouter } from "./admin-companies";
import { reschedulesRouter } from "./reschedules";

export const appRouter = router({
  auth: authRouter,
  // members.ts (self-service) and staff-directory.ts (staff administering
  // other people's accounts) are two files merged into one public namespace —
  // the tRPC contract is unchanged even though the code moved. See
  // documents/ARCHITECTURE.md (§6).
  members: router({ ...memberProcedures, ...staffDirectoryProcedures }),
  plans: plansRouter,
  classes: classesRouter,
  // bookings.ts (member self-service) and front-desk.ts (staff check-in
  // tools) are two files merged into one namespace — same pattern as
  // members/staff-directory above. See documents/ARCHITECTURE.md.
  bookings: router({ ...memberBookingProcedures, ...frontDeskProcedures }),
  reschedules: reschedulesRouter,
  // corporate-bookings.ts (member) + corporate-front-desk.ts (staff) — same
  // audience split as bookings/front-desk, kept as a SEPARATE engine rather
  // than merged with it. Four verified behavioural divergences; see the file
  // comment in corporate-bookings.ts and documents/ARCHITECTURE.md (§6).
  corporateBookings: router({ ...memberCorporateBookingProcedures, ...corporateFrontDeskProcedures }),
  payments: paymentsRouter,
  // admin/dashboard.ts, admin/revenue.ts and admin/attendance.ts, one per
  // consuming page (/admin, /admin/reports, /admin/attendance) — merged into
  // one namespace the same way members/staff-directory are above.
  admin: router({ ...dashboardProcedures, ...revenueProcedures, ...attendanceProcedures }),
  adminCompanies: adminCompaniesRouter,
  notifications: notificationsRouter,
  trainers: trainersRouter,
});

export type AppRouter = typeof appRouter;
