/**
 * Periods as people write them in a search: a day, a month, a year, "last
 * week", "settimana scorsa", or a span `a..b`. English and Italian always work,
 * whatever the interface language, like the `in:` folder names.
 */

export interface DateRange {
  /** First instant of the period (unix ms, local time). */
  start: number;
  /** First instant AFTER the period. */
  end: number;
}

const MONTHS = [
  ["january", "gennaio"], ["february", "febbraio"], ["march", "marzo"], ["april", "aprile"],
  ["may", "maggio"], ["june", "giugno"], ["july", "luglio"], ["august", "agosto"],
  ["september", "settembre"], ["october", "ottobre"], ["november", "novembre"], ["december", "dicembre"],
];

type Unit = "day" | "week" | "month" | "year";

const UNITS = new Map<string, Unit>(Object.entries({
  day: "day", days: "day", giorno: "day", giorni: "day",
  week: "week", weeks: "week", settimana: "week", settimane: "week",
  month: "month", months: "month", mese: "month", mesi: "month",
  year: "year", years: "year", anno: "year", anni: "year",
} as Record<string, Unit>));

const SINGLE_DAYS = new Map([["today", 0], ["oggi", 0], ["yesterday", -1], ["ieri", -1], ["l'altro ieri", -2], ["altro ieri", -2]]);

/** Calendar arithmetic through the Date constructor, so a DST change never shifts midnight. */
function days(year: number, month: number, day: number, length = 1): DateRange {
  return { start: new Date(year, month, day).getTime(), end: new Date(year, month, day + length).getTime() };
}

function months(year: number, month: number, length = 1): DateRange {
  return { start: new Date(year, month, 1).getTime(), end: new Date(year, month + length, 1).getTime() };
}

/** The calendar unit `offset` units away from the current one; weeks start on Monday. */
function calendarUnit(unit: Unit, offset: number, now: Date): DateRange {
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
  switch (unit) {
    case "day": return days(y, m, d + offset);
    case "week": return days(y, m, d - ((now.getDay() + 6) % 7) + offset * 7, 7);
    case "month": return months(y, m + offset);
    case "year": return months(y + offset, 0, 12);
  }
}

/** The last `count` units up to and including today. */
function trailing(unit: Unit, count: number, now: Date): DateRange {
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
  const start =
    unit === "year" ? new Date(y - count, m, d)
    : unit === "month" ? new Date(y, m - count, d)
    : new Date(y, m, d - count * (unit === "week" ? 7 : 1));
  return { start: start.getTime(), end: days(y, m, d).end };
}

function parseSingle(text: string, now: Date): DateRange | null {
  const numeric = text.match(/^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?$/);
  if (numeric) {
    const year = Number(numeric[1]);
    if (!numeric[2]) return year >= 1970 && year <= 2200 ? months(year, 0, 12) : null;
    const month = Number(numeric[2]) - 1;
    if (month < 0 || month > 11) return null;
    if (!numeric[3]) return months(year, month);
    const day = Number(numeric[3]);
    // 2026-02-30 is a typo, not the 2nd of March.
    return day >= 1 && new Date(year, month, day).getMonth() === month ? days(year, month, day) : null;
  }

  const dayOffset = SINGLE_DAYS.get(text);
  if (dayOffset !== undefined) return calendarUnit("day", dayOffset, now);

  const words = text.split(" ");
  const month = MONTHS.findIndex((names) => names.includes(words[0]!));
  if (month >= 0 && words.length === 1) {
    // A bare month is the latest one that has begun.
    return months(now.getFullYear() - (month > now.getMonth() ? 1 : 0), month);
  }
  if (month >= 0 && words.length === 2 && /^\d{4}$/.test(words[1]!)) return months(Number(words[1]), month);

  if (words.length === 2) {
    const [a, b] = words as [string, string];
    const before = UNITS.get(b);
    if (before && /^(this|questo|questa)$/.test(a)) return calendarUnit(before, 0, now);
    if (before && /^(last|previous|scorso|scorsa)$/.test(a)) return calendarUnit(before, -1, now);
    const after = UNITS.get(a);
    if (after && /^(scorso|scorsa|passato|passata)$/.test(b)) return calendarUnit(after, -1, now);
  }
  const count = text.match(/^(?:last|past|ultimi|ultime) (\d{1,3}) (\w+)$/);
  const unit = count && UNITS.get(count[2]!);
  return unit && Number(count[1]) > 0 ? trailing(unit, Number(count[1]), now) : null;
}

/** Null when the text is not a period. `a..b` includes both ends; either may be left out. */
export function parseDateRange(input: string, now: Date = new Date()): DateRange | null {
  const text = input.trim().toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ");
  const span = text.match(/^(.*?)\.\.(.*)$/);
  if (!span) return parseSingle(text, now);
  const [from, to] = [span[1]!.trim(), span[2]!.trim()];
  if (!from && !to) return null;
  const first = from ? parseSingle(from, now) : null;
  const last = to ? parseSingle(to, now) : null;
  if ((from && !first) || (to && !last)) return null;
  const range = { start: first?.start ?? 0, end: last?.end ?? Number.MAX_SAFE_INTEGER };
  return range.start < range.end ? range : null;
}
