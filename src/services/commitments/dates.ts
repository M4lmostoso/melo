/** `messages.date` is seconds on IMAP and milliseconds on Gmail. */
export function toMs(date: number): number {
  return date < 1e12 ? date * 1000 : date;
}

/** Local calendar day "YYYY-MM-DD" of an epoch in ms. */
export function isoDayLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * A task due date is a DAY, not a time: stored as 00:00 UTC of that calendar
 * day, the value the task date picker writes (`new Date("YYYY-MM-DD")`).
 */
export function dayTimestamp(year: number, monthIndex: number, day: number): number {
  return Math.floor(Date.UTC(year, monthIndex, day) / 1000);
}

/** The day the message was received (local calendar), as a due-date value. */
export function messageDayTimestamp(messageMs: number): number {
  const d = new Date(messageMs);
  return dayTimestamp(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Business days added to the message date when the mail gives no clear deadline. */
export const DEFAULT_DUE_BUSINESS_DAYS = 2;

/**
 * Fallback deadline of a commitment whose mail sets none: the day
 * `DEFAULT_DUE_BUSINESS_DAYS` working days (Mon–Fri) after the local day the
 * message was received. Holidays are not considered.
 */
export function defaultCommitmentDue(messageMs: number, businessDays = DEFAULT_DUE_BUSINESS_DAYS): number {
  const r = new Date(messageMs);
  // Calendar arithmetic on a UTC date: no DST, no time of day.
  const d = new Date(Date.UTC(r.getFullYear(), r.getMonth(), r.getDate()));
  let left = businessDays;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return Math.floor(d.getTime() / 1000);
}
