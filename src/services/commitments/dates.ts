/** `messages.date` is seconds on IMAP and milliseconds on Gmail. */
export function toMs(date: number): number {
  return date < 1e12 ? date * 1000 : date;
}

/** Local calendar day "YYYY-MM-DD" of an epoch in ms. */
export function isoDayLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
