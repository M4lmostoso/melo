import { describe, it, expect, vi, beforeEach } from "vitest";

const select = vi.fn();
const getSetting = vi.fn();
const isAllowlisted = vi.fn();
vi.mock("@/services/db/connection", () => ({ getDb: async () => ({ select }) }));
vi.mock("@/services/db/accounts", () => ({
  getAllAccounts: async () => [{ email: "Me@x.it", display_name: "Mario Rossi", imap_username: "login@y.it" }],
}));
vi.mock("@/services/db/sendAsAliases", () => ({ getAllAliasEmails: async () => [{ email: "alias@z.it" }] }));
vi.mock("@/services/db/settings", () => ({ getSetting: (k: string) => getSetting(k) }));
vi.mock("@/services/db/phishingAllowlist", () => ({ isPhishingAllowlisted: (...a: unknown[]) => isAllowlisted(...a) }));
vi.mock("@/stores/contactsStore", () => ({
  useContactsStore: { getState: () => ({ contactsMap: { "anna@acme.it": "Anna Verdi" } }) },
}));

import { clearSenderFactsCache, getSenderWarnings } from "./senderCheck";

describe("getSenderWarnings", () => {
  beforeEach(() => {
    clearSenderFactsCache();
    select.mockReset().mockResolvedValue([{ email: "anna@acme.it" }]);
    getSetting.mockReset().mockResolvedValue(null);
    isAllowlisted.mockReset().mockResolvedValue(false);
  });

  it("warns, reading the correspondents once for several messages", async () => {
    expect(await getSenderWarnings("a", "Anna Verdi", "anna@evil.example")).toHaveLength(1);
    expect(await getSenderWarnings("a", "Mario Rossi", "m@evil.example")).toHaveLength(1);
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0]![1]).toEqual(["me@x.it", "login@y.it", "alias@z.it"]);
  });

  it("stays silent when detection is off or the sender is trusted", async () => {
    getSetting.mockResolvedValueOnce("false");
    expect(await getSenderWarnings("a", "Anna Verdi", "anna@evil.example")).toEqual([]);
    isAllowlisted.mockResolvedValueOnce(true);
    expect(await getSenderWarnings("a", "Anna Verdi", "anna@evil.example")).toEqual([]);
  });

  it("tries again after a failed read", async () => {
    select.mockRejectedValueOnce(new Error("busy"));
    await expect(getSenderWarnings("a", "Anna Verdi", "anna@evil.example")).rejects.toThrow("busy");
    expect(await getSenderWarnings("a", "Anna Verdi", "anna@evil.example")).toHaveLength(1);
  });
});
