import { describe, it, expect } from "vitest";
import { parseCommitments, resolveCommitmentDue } from "./validate";
import type { AutoTaskContext } from "@/services/db/tasks";

const NEW_TEXT = "Ciao Mario,\nti mando l’offerta   firmata entro venerdì.\nGrazie";
const ctx: AutoTaskContext[] = [
  { ref: 1, taskId: "t1", direction: "incoming", title: "Ricevere offerta", due: null, evidence: "x", state: "open" },
  { ref: 2, taskId: "t2", direction: "outgoing", title: "Vecchia", due: null, evidence: "y", state: "discarded" },
];
const item = (o: Record<string, unknown>) => JSON.stringify([{
  action: "new", ref: null, direction: "outgoing", title: "Inviare offerta a Mario",
  evidence: "ti mando l'offerta firmata entro venerdì", due: "2027-01-15", ...o,
}]);

describe("parseCommitments", () => {
  it("keeps an item whose evidence differs only by apostrophes, spaces and case", () => {
    const out = parseCommitments(item({ evidence: "Ti mando l'offerta firmata entro venerdì." }), NEW_TEXT, ctx);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ action: "new", direction: "outgoing", title: "Inviare offerta a Mario", ref: null });
  });

  it("drops an item whose evidence is not in the text", () => {
    expect(parseCommitments(item({ evidence: "ti mando il preventivo lunedì" }), NEW_TEXT, ctx)).toEqual([]);
  });

  it("drops a too-short evidence that would match anything", () => {
    expect(parseCommitments(item({ evidence: "ti" }), NEW_TEXT, ctx)).toEqual([]);
  });

  it("drops reschedule/maybe_done with a ref outside the context", () => {
    expect(parseCommitments(item({ action: "reschedule", ref: 9 }), NEW_TEXT, ctx)).toEqual([]);
    expect(parseCommitments(item({ action: "maybe_done", ref: null }), NEW_TEXT, ctx)).toEqual([]);
  });

  it("drops any item pointing at a discarded task", () => {
    expect(parseCommitments(item({ action: "reschedule", ref: 2 }), NEW_TEXT, ctx)).toEqual([]);
  });

  it("keeps a valid reschedule on an open task", () => {
    expect(parseCommitments(item({ action: "reschedule", ref: 1 }), NEW_TEXT, ctx)[0]).toMatchObject({ action: "reschedule", ref: 1 });
  });

  it("drops invalid action, direction or empty title", () => {
    expect(parseCommitments(item({ action: "delete" }), NEW_TEXT, ctx)).toEqual([]);
    expect(parseCommitments(item({ direction: "sideways" }), NEW_TEXT, ctx)).toEqual([]);
    expect(parseCommitments(item({ title: "  " }), NEW_TEXT, ctx)).toEqual([]);
  });

  it("returns [] for an answer with no JSON or an empty array", () => {
    expect(parseCommitments("Non ci sono impegni.", NEW_TEXT, ctx)).toEqual([]);
    expect(parseCommitments("[]", NEW_TEXT, ctx)).toEqual([]);
    expect(parseCommitments("[{broken", NEW_TEXT, ctx)).toEqual([]);
  });

  it("reads the array even with prose around it", () => {
    expect(parseCommitments("Ecco:\n" + item({}) + "\nFine", NEW_TEXT, ctx)).toHaveLength(1);
  });
});

describe("resolveCommitmentDue", () => {
  it("turns a calendar date into the end of that local day, in seconds", () => {
    expect(resolveCommitmentDue("2027-01-15")).toBe(Math.floor(new Date(2027, 0, 15, 23, 59, 59).getTime() / 1000));
  });
  it("returns null for anything else", () => {
    expect(resolveCommitmentDue("ASAP")).toBeNull();
    expect(resolveCommitmentDue(null)).toBeNull();
    expect(resolveCommitmentDue("2027-02-31")).toBeNull();
    expect(resolveCommitmentDue(1800000000)).toBeNull();
  });
});

describe("repeated items", () => {
  it("keeps one copy of the same item answered twice", () => {
    const one = { action: "new", ref: null, direction: "outgoing", title: "Inviare offerta a Mario",
      evidence: "ti mando l'offerta firmata entro venerdì", due: null };
    const raw = JSON.stringify([one, { ...one, title: "Inviare l'offerta" }]);
    expect(parseCommitments(raw, NEW_TEXT, ctx)).toHaveLength(1);
  });
});

describe("due before the message", () => {
  it("drops a due date earlier than the message day, keeping the task", () => {
    const msgDayStartS = Math.floor(new Date(2027, 0, 10).getTime() / 1000);
    const raw = item({ due: "2026-01-15" });
    const out = parseCommitments(raw, NEW_TEXT, ctx, msgDayStartS);
    expect(out).toHaveLength(1);
    expect(out[0]!.due).toBeNull();
    expect(parseCommitments(item({ due: "2027-01-10" }), NEW_TEXT, ctx, msgDayStartS)[0]!.due).not.toBeNull();
  });
});
