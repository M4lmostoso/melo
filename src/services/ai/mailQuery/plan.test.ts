import { describe, it, expect } from "vitest";
import { parseQueryPlan, parseDay, hasStructuralFilters, describePlan } from "./plan";

describe("parseQueryPlan", () => {
  it("reads a plan wrapped in prose or code fences", () => {
    const plan = parseQueryPlan('Here it is:\n```json\n{"op":"count","from":["Diego Gando"],"after":"2026-11-15"}\n```');
    expect(plan).toMatchObject({ op: "count", from: ["Diego Gando"], direction: "any", folder: "all", limit: 20 });
    expect(plan!.afterMs).toBe(new Date(2026, 10, 15).getTime());
  });

  it("returns null when there is no JSON object", () => {
    expect(parseQueryPlan("I cannot help with that")).toBeNull();
    expect(parseQueryPlan("{not json}")).toBeNull();
    expect(parseQueryPlan("[1,2]")).toBeNull();
  });

  it("drops unknown values instead of trusting them", () => {
    const plan = parseQueryPlan(
      '{"op":"DELETE","group_by":"x","direction":"up","folder":"; DROP TABLE","after":"yesterday","limit":9999,"unread":"yes","sql":"SELECT 1"}',
    )!;
    expect(plan).toMatchObject({ op: "answer", direction: "any", folder: "all", limit: 50 });
    expect(plan.afterMs).toBeUndefined();
    expect(plan.unread).toBeUndefined();
    expect(plan).not.toHaveProperty("sql");
  });

  it("turns a group without a valid key into a count", () => {
    expect(parseQueryPlan('{"op":"group"}')!.op).toBe("count");
    expect(parseQueryPlan('{"op":"group","group_by":"sender"}')).toMatchObject({ op: "group", groupBy: "sender" });
  });

  it("drops an inverted date range", () => {
    const plan = parseQueryPlan('{"op":"count","after":"2026-12-01","before":"2026-11-01"}')!;
    expect(plan.afterMs).toBeUndefined();
    expect(plan.beforeMs).toBeUndefined();
  });

  it("accepts a single person as a string and caps the lists", () => {
    expect(parseQueryPlan('{"from":"Mario"}')!.from).toEqual(["Mario"]);
    expect(parseQueryPlan('{"to":["a","b","c","d","e","f","g"]}')!.to).toHaveLength(5);
  });
});

describe("parseDay", () => {
  it("accepts only real calendar days", () => {
    expect(parseDay("2026-02-28")).toBe(new Date(2026, 1, 28).getTime());
    expect(parseDay("2026-02-30")).toBeUndefined();
    expect(parseDay("28/02/2026")).toBeUndefined();
  });
});

describe("hasStructuralFilters / describePlan", () => {
  it("treats keywords alone as a content question", () => {
    expect(hasStructuralFilters(parseQueryPlan('{"op":"answer","text":"contratto"}')!)).toBe(false);
    expect(hasStructuralFilters(parseQueryPlan('{"op":"answer","from":["Mario"]}')!)).toBe(true);
  });

  it("describes the filters for the answer model", () => {
    const text = describePlan(parseQueryPlan('{"op":"count","from":["Diego Gando"],"after":"2026-11-15"}')!);
    expect(text).toBe("from Diego Gando, on or after 2026-11-15, trash and spam excluded");
  });
});
