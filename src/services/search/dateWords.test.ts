import { describe, it, expect } from "vitest";
import { parseDateRange } from "./dateWords";

// Friday 1 January 2027: the week and the last month both straddle the year.
const NOW = new Date(2027, 0, 1, 15, 30);
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

describe("parseDateRange", () => {
  it.each([
    ["today", day(2027, 1, 1), day(2027, 1, 2)],
    ["Ieri", day(2026, 12, 31), day(2027, 1, 1)],
    ["l’altro ieri", day(2026, 12, 30), day(2026, 12, 31)],
    ["this week", day(2026, 12, 28), day(2027, 1, 4)],
    ["settimana scorsa", day(2026, 12, 21), day(2026, 12, 28)],
    ["scorsa settimana", day(2026, 12, 21), day(2026, 12, 28)],
    ["last month", day(2026, 12, 1), day(2027, 1, 1)],
    ["anno scorso", day(2026, 1, 1), day(2027, 1, 1)],
    ["last 7 days", day(2026, 12, 25), day(2027, 1, 2)],
    ["ultimi 2 mesi", day(2026, 11, 1), day(2027, 1, 2)],
    ["2026", day(2026, 1, 1), day(2027, 1, 1)],
    ["2026-03", day(2026, 3, 1), day(2026, 4, 1)],
    ["2026/3/5", day(2026, 3, 5), day(2026, 3, 6)],
    ["marzo", day(2026, 3, 1), day(2026, 4, 1)],
    ["march 2025", day(2025, 3, 1), day(2025, 4, 1)],
    ["2026-01..2026-03", day(2026, 1, 1), day(2026, 4, 1)],
    ["ieri..oggi", day(2026, 12, 31), day(2027, 1, 2)],
    ["..2025", 0, day(2026, 1, 1)],
  ])("reads %j", (text, start, end) => {
    expect(parseDateRange(text, NOW)).toEqual({ start, end });
  });

  it.each(["", "..", "2026-02-30", "2026-13", "budget", "last", "2026-03..2026-01", "ieri..boh", "constructor"])(
    "rejects %j",
    (text) => expect(parseDateRange(text, NOW)).toBeNull(),
  );
});
