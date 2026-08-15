/**
 * The three cancellation/reschedule windows. Kept as three distinct values —
 * they were declared separately across three files and genuinely differ.
 * Gathering them here makes that visible; it does not make them equal.
 */

/** Members may cancel a personal booking free of charge up to this many hours
 * before the class starts. Cancelling later still frees the spot but forfeits
 * the credit. */
export const FREE_CANCELLATION_HOURS = 12;

/** Members may reschedule free of charge up to this many hours before the
 * original class starts. More generous than the cancellation policy. */
export const FREE_RESCHEDULE_HOURS = 4;

/** Corporate members may cancel a company-credit booking free of charge up to
 * this many hours before the class starts. */
export const CORPORATE_FREE_CANCELLATION_HOURS = 24;
