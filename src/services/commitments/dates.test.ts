import { describe, it, expect } from "vitest";
import { defaultCommitmentDue } from "./dates";

const day = (y: number, m: number, d: number) => Date.UTC(y, m, d) / 1000;

describe("defaultCommitmentDue", () => {
  it("adds two working days midweek", () => {
    // Monday 14 Dec 2026 → Wednesday 16
    expect(defaultCommitmentDue(new Date(2026, 11, 14, 9).getTime())).toBe(day(2026, 11, 16));
  });
  it("skips the weekend from Thursday and Friday", () => {
    expect(defaultCommitmentDue(new Date(2026, 11, 17, 18).getTime())).toBe(day(2026, 11, 21));
    expect(defaultCommitmentDue(new Date(2026, 11, 18, 10).getTime())).toBe(day(2026, 11, 22));
  });
  it("counts from Monday for mail received at the weekend", () => {
    expect(defaultCommitmentDue(new Date(2026, 11, 19, 10).getTime())).toBe(day(2026, 11, 22));
    expect(defaultCommitmentDue(new Date(2026, 11, 20, 23, 30).getTime())).toBe(day(2026, 11, 22));
  });
  it("returns the bare day, with no time", () => {
    expect(defaultCommitmentDue(new Date(2026, 11, 14, 9).getTime()) % 86400).toBe(0);
  });
  it("crosses month and year boundaries", () => {
    expect(defaultCommitmentDue(new Date(2026, 11, 31, 8).getTime())).toBe(day(2027, 0, 4));
  });
});
