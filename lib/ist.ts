/**
 * Calendar days in India. Servers run in UTC and a browser can be anywhere, so
 * "today", "starts on" and "expires on" must never use the local clock's day.
 * India has one fixed offset (+05:30, no daylight saving).
 */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The IST day an instant falls on, as YYYY-MM-DD (what a date input uses). */
export function istDay(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 00:00 IST on a YYYY-MM-DD day. */
export function istDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000+05:30`);
}

/** The last millisecond of a YYYY-MM-DD day in IST. */
export function istDayEnd(day: string): Date {
  return new Date(`${day}T23:59:59.999+05:30`);
}
