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
    expect(tasks.map((t) => [t.title, t.dueDate])).toEqual([
      ["A", 1797618581 + 172800],
      ["B", 1797618581 + 86400],
    ]);
  });

  it("turns a calendar date into a timestamp", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '[{"title": "Send report", "dueDate": "2026-12-20", "priority": "high", "direction": "incoming"}]',
    );
    const [task] = await extractTasks("t1", "acc1", [makeMessage()]);
    expect(task!.dueDate).toBe(Math.floor(new Date(2026, 11, 20, 23, 59, 59).getTime() / 1000));
  });
});

describe("resolveDueDate", () => {
  const now = new Date(2026, 11, 18, 10, 0, 0).getTime();
  const nowS = Math.floor(now / 1000);

  it("puts a date at the end of that local day", () => {
    expect(resolveDueDate("2026-12-19", now)).toBe(Math.floor(new Date(2026, 11, 19, 23, 59, 59).getTime() / 1000));
  });

  it("gives ASAP 24 hours and no deadline 48 hours", () => {
    expect(resolveDueDate("ASAP", now)).toBe(nowS + 86_400);
    expect(resolveDueDate(null, now)).toBe(nowS + 172_800);
    expect(resolveDueDate(undefined, now)).toBe(nowS + 172_800);
    expect(resolveDueDate("next week", now)).toBe(nowS + 172_800);
  });

  it("rejects impossible dates", () => {
    expect(resolveDueDate("2026-02-31", now)).toBe(nowS + 172_800);
  });

  it("still accepts Unix timestamps, in seconds or milliseconds", () => {
    expect(resolveDueDate(1735689600, now)).toBe(1735689600);
    expect(resolveDueDate(1735689600000, now)).toBe(1735689600);
  });
});
