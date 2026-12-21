import { extractTask, extractTasks, resolveDueDate } from "./taskExtraction";
import type { DbMessage } from "@/services/db/messages";

vi.mock("./aiService", () => ({
  extractTaskFromThread: vi.fn(),
}));

const { extractTaskFromThread } = await import("./aiService");

function makeMessage(overrides: Partial<DbMessage> = {}): DbMessage {
  return {
    id: "msg1",
    account_id: "acc1",
    thread_id: "t1",
    from_address: "sender@example.com",
    from_name: "Sender",
    to_addresses: "user@example.com",
    cc_addresses: null,
    bcc_addresses: null,
    reply_to: null,
    subject: "Meeting follow-up",
    snippet: "Please review the attached",
    date: Date.now(),
    is_read: 1,
    is_starred: 0,
    body_html: null,
    body_text: "Please review the attached document by Friday.",
    body_cached: 1,
    raw_size: null,
    internal_date: null,
    list_unsubscribe: null,
    list_unsubscribe_post: null,
    auth_results: null,
    message_id_header: null,
    references_header: null,
    in_reply_to_header: null,
    imap_uid: null,
    imap_folder: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("taskExtraction", () => {
  it("parses valid JSON response", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '{"title": "Review document", "description": "Review the attached doc", "dueDate": 1735689600, "priority": "high"}',
    );
    const result = await extractTask("t1", "acc1", [makeMessage()]);
    expect(result.title).toBe("Review document");
    expect(result.description).toBe("Review the attached doc");
    expect(result.dueDate).toBe(1735689600);
    expect(result.priority).toBe("high");
  });

  it("handles JSON wrapped in markdown code fences", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '```json\n{"title": "Review document", "description": null, "dueDate": null, "priority": "medium"}\n```',
    );
    const result = await extractTask("t1", "acc1", [makeMessage()]);
    expect(result.title).toBe("Review document");
    expect(result.priority).toBe("medium");
  });

  it("falls back on invalid JSON", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue("not valid json");
    const result = await extractTask("t1", "acc1", [makeMessage()]);
    expect(result.title).toBe("Follow up on: Meeting follow-up");
    expect(result.priority).toBe("medium");
  });

  it("falls back on invalid priority", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '{"title": "Test", "priority": "super-urgent"}',
    );
    const result = await extractTask("t1", "acc1", [makeMessage()]);
    expect(result.priority).toBe("medium");
  });

  it("falls back on empty title", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '{"title": "", "priority": "low"}',
    );
    const result = await extractTask("t1", "acc1", [makeMessage()]);
    expect(result.title).toBe("Follow up on: Meeting follow-up");
  });

  it("folds arithmetic the model wrote inside the JSON instead of losing every task", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '[{"title": "A", "dueDate": 1797618581 + 172800, "priority": "medium", "direction": "incoming"},' +
        ' {"title": "B", "dueDate": 1797618581 + 86400, "priority": "high", "direction": "outgoing"}]',
    );
    const tasks = await extractTasks("t1", "acc1", [makeMessage()]);
    const localDay = (s: number) => { const d = new Date(s * 1000); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 1000; };
    expect(tasks.map((t) => [t.title, t.dueDate])).toEqual([
      ["A", localDay(1797618581 + 172800)],
      ["B", localDay(1797618581 + 86400)],
    ]);
  });

  it("turns a calendar date into a bare day", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '[{"title": "Send report", "dueDate": "2026-12-20", "priority": "high", "direction": "incoming"}]',
    );
    const [task] = await extractTasks("t1", "acc1", [makeMessage()]);
    expect(task!.dueDate).toBe(Date.UTC(2026, 11, 20) / 1000);
  });
});

describe("resolveDueDate", () => {
  const now = new Date(2026, 11, 18, 10, 0, 0).getTime();
  const day = (y: number, m: number, d: number) => Date.UTC(y, m, d) / 1000;

  it("keeps the date as a bare day, with no time", () => {
    expect(resolveDueDate("2026-12-19", now)).toBe(day(2026, 11, 19));
  });

  // now = Friday 18 Dec 2026
  it("gives ASAP tomorrow and no deadline 2 working days", () => {
    expect(resolveDueDate("ASAP", now)).toBe(day(2026, 11, 19));
    expect(resolveDueDate(null, now)).toBe(day(2026, 11, 22));
    expect(resolveDueDate(undefined, now)).toBe(day(2026, 11, 22));
    expect(resolveDueDate("next week", now)).toBe(day(2026, 11, 22));
  });

  it("counts working days midweek and across the year boundary", () => {
    expect(resolveDueDate(null, new Date(2026, 11, 14, 9).getTime())).toBe(day(2026, 11, 16));
    expect(resolveDueDate(null, new Date(2026, 11, 31, 22).getTime())).toBe(day(2027, 0, 4));
  });

  it("rejects impossible dates", () => {
    expect(resolveDueDate("2026-02-31", now)).toBe(day(2026, 11, 22));
  });

  it("reduces Unix timestamps, in seconds or milliseconds, to their local day", () => {
    const ms = new Date(2025, 0, 1, 15, 30).getTime();
    expect(resolveDueDate(Math.floor(ms / 1000), now)).toBe(day(2025, 0, 1));
    expect(resolveDueDate(ms, now)).toBe(day(2025, 0, 1));
  });
});
