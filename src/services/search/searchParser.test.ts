import { describe, it, expect } from "vitest";
import { parseSearchQuery, hasSearchOperators } from "./searchParser";

describe("parseSearchQuery", () => {
  it("parses plain text with no operators", () => {
    const result = parseSearchQuery("hello world");
    expect(result.freeText).toBe("hello world");
    expect(result.from).toBeUndefined();
  });

  it("parses from: operator", () => {
    const result = parseSearchQuery("from:john@example.com");
    expect(result.from).toBe("john@example.com");
    expect(result.freeText).toBe("");
  });

  it("parses to: operator", () => {
    const result = parseSearchQuery("to:jane@example.com");
    expect(result.to).toBe("jane@example.com");
  });

  it("parses subject: operator", () => {
    const result = parseSearchQuery("subject:meeting");
    expect(result.subject).toBe("meeting");
  });

  it("parses has:attachment", () => {
    const result = parseSearchQuery("has:attachment");
    expect(result.hasAttachment).toBe(true);
  });

  it("parses is:unread", () => {
    const result = parseSearchQuery("is:unread");
    expect(result.isUnread).toBe(true);
  });

  it("parses is:read", () => {
    const result = parseSearchQuery("is:read");
    expect(result.isRead).toBe(true);
  });

  it("parses is:starred", () => {
    const result = parseSearchQuery("is:starred");
    expect(result.isStarred).toBe(true);
  });

  it("parses is:ricevuta (and is:ricevute)", () => {
    expect(parseSearchQuery("is:ricevuta").isPecReceipt).toBe(true);
    expect(parseSearchQuery("is:ricevute").isPecReceipt).toBe(true);
  });

  it("parses before: date", () => {
    const result = parseSearchQuery("before:2024/01/15");
    expect(result.before).toBeDefined();
    const date = new Date(2024, 0, 15);
    expect(result.before).toBe(date.getTime());
  });

  it("parses after: date with dashes", () => {
    const result = parseSearchQuery("after:2024-06-01");
    expect(result.after).toBeDefined();
    const date = new Date(2024, 5, 1);
    expect(result.after).toBe(date.getTime());
  });

  it("parses label: operator", () => {
    const result = parseSearchQuery("label:work");
    expect(result.label).toBe("work");
  });

  it("parses quoted values", () => {
    const result = parseSearchQuery('from:"John Doe" subject:"Project Update"');
    expect(result.from).toBe("John Doe");
    expect(result.subject).toBe("Project Update");
  });

  it("combines operators with free text", () => {
    const result = parseSearchQuery("budget report from:john@example.com is:unread");
    expect(result.freeText).toBe("budget report");
    expect(result.from).toBe("john@example.com");
    expect(result.isUnread).toBe(true);
  });

  it("handles multiple operators together", () => {
    const result = parseSearchQuery("from:alice to:bob has:attachment is:starred");
    expect(result.from).toBe("alice");
    expect(result.to).toBe("bob");
    expect(result.hasAttachment).toBe(true);
    expect(result.isStarred).toBe(true);
    expect(result.freeText).toBe("");
  });

  it("allows space after colon in operators", () => {
    const result = parseSearchQuery("from: tom has: attachment");
    expect(result.from).toBe("tom");
    expect(result.hasAttachment).toBe(true);
    expect(result.freeText).toBe("");
  });

  it("handles empty query", () => {
    const result = parseSearchQuery("");
    expect(result.freeText).toBe("");
  });

  it("ignores invalid has: values", () => {
    const result = parseSearchQuery("has:nothing");
    expect(result.hasAttachment).toBeUndefined();
  });

  it("ignores invalid is: values", () => {
    const result = parseSearchQuery("is:banana");
    expect(result.isUnread).toBeUndefined();
    expect(result.isRead).toBeUndefined();
    expect(result.isStarred).toBeUndefined();
  });

  it("ignores invalid date formats", () => {
    const result = parseSearchQuery("before:notadate");
    expect(result.before).toBeUndefined();
  });
});

describe("hasSearchOperators", () => {
  it("returns true for queries with operators", () => {
    expect(hasSearchOperators("from:test")).toBe(true);
    expect(hasSearchOperators("is:unread hello")).toBe(true);
    expect(hasSearchOperators("has:attachment")).toBe(true);
  });

  it("returns false for plain text", () => {
    expect(hasSearchOperators("hello world")).toBe(false);
    expect(hasSearchOperators("just searching")).toBe(false);
  });
});

describe("cc:, filename:, date: and negated operators", () => {
  it("parses cc: and the attachment name aliases", () => {
    expect(parseSearchQuery("cc:anna")).toEqual({ freeText: "", cc: "anna" });
    expect(parseSearchQuery('filename:"offerta 2026"').filename).toBe("offerta 2026");
    expect(parseSearchQuery("allegato:*.pdf").filename).toBe(".pdf");
    expect(parseSearchQuery("filename:*").filename).toBeUndefined();
  });

  it("reads a period of several words without quotes and keeps the rest as text", () => {
    const result = parseSearchQuery("fattura date:settimana scorsa enel from:x");
    expect(result.dateRange).toBeDefined();
    expect(result.freeText).toBe("fattura enel");
    expect(result.from).toBe("x");
  });

  it("does not swallow a word after a complete date", () => {
    const result = parseSearchQuery("date:today budget");
    expect(result.freeText).toBe("budget");
    expect(result.dateRange).toBeDefined();
  });

  it("leaves date: alone when what follows is not a date", () => {
    expect(parseSearchQuery("data: vedi sotto")).toEqual({ freeText: "data: vedi sotto" });
  });

  it("accepts words in before: and after:", () => {
    const yesterday = new Date();
    yesterday.setHours(0, 0, 0, 0);
    yesterday.setDate(yesterday.getDate() - 1);
    expect(parseSearchQuery("after:ieri").after).toBe(yesterday.getTime());
    expect(parseSearchQuery("before:yesterday").before).toBe(yesterday.getTime());
  });

  it("collects negated operators apart from the positive ones", () => {
    const result = parseSearchQuery("budget from:anna -from:marco -has:attachment -draft");
    expect(result.from).toBe("anna");
    expect(result.excluded).toEqual([{ from: "marco" }, { hasAttachment: true }]);
    expect(result.freeText).toBe("budget -draft");
  });

  it("ignores a negated operator whose value means nothing", () => {
    expect(parseSearchQuery("-is:banana").excluded).toBeUndefined();
  });
});
