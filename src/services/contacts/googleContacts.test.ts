import { describe, it, expect, beforeEach, vi } from "vitest";

const settings = new Map<string, string>();
const importContact = vi.fn(async () => {});
const select = vi.fn();
const execute = vi.fn();

vi.mock("../db/connection", () => ({
  getDb: vi.fn(async () => ({ select, execute })),
  selectFirstBy: vi.fn(async () => ({
    id: "acc", email: "me@x.it", access_token: "a", refresh_token: "r",
    token_expires_at: 9999999999, provider: "gmail_api",
  })),
}));
vi.mock("../db/settings", () => ({
  getSetting: vi.fn(async (k: string) => settings.get(k) ?? null),
  getSecureSetting: vi.fn(async () => null),
  setSetting: vi.fn(async (k: string, v: string) => void settings.set(k, v)),
}));
vi.mock("@/utils/crypto", () => ({
  encryptValue: vi.fn(async (v: string) => v),
  decryptValue: vi.fn(async (v: string) => v),
}));
vi.mock("../gmail/auth", () => ({ refreshAccessToken: vi.fn() }));
vi.mock("../db/contacts", () => ({ importContact }));

import { GoogleContactsClient, syncGoogleContacts, mapGooglePhoneType } from "./googleContacts";

describe("mapGooglePhoneType", () => {
  it("maps Google types", () => {
    expect(mapGooglePhoneType("mobile")).toBe("mobile");
    expect(mapGooglePhoneType("work")).toBe("work");
    expect(mapGooglePhoneType("main")).toBe("work");
    expect(mapGooglePhoneType("home")).toBe("other");
    expect(mapGooglePhoneType(undefined)).toBe("other");
  });
});

describe("syncGoogleContacts extras", () => {
  let list: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    settings.clear();
    settings.set("google_client_id", "cid");
    list = vi.spyOn(GoogleContactsClient.prototype, "listContacts").mockResolvedValue({
      connections: [
        {
          resourceName: "people/1", etag: "e",
          names: [{ displayName: "Mario Rossi" }],
          emailAddresses: [{ value: "mario@acme.it" }],
          phoneNumbers: [{ value: "+39 333 1234567", type: "mobile" }],
          organizations: [{ name: "Acme", title: "CTO" }],
        },
        {
          resourceName: "people/2", etag: "e",
          emailAddresses: [{ value: "bare@x.it" }],
        },
      ],
      nextSyncToken: "tok2",
    });
  });

  it("passes phones and organisation as extras", async () => {
    await syncGoogleContacts("acc");
    expect(importContact).toHaveBeenCalledWith("mario@acme.it", "Mario Rossi", {
      phones: [{ value: "+39 333 1234567", type: "mobile", source: "google" }],
      company: "Acme",
      jobTitle: "CTO",
    });
  });

  it("passes nothing when Google has no phones/organisations", async () => {
    await syncGoogleContacts("acc");
    expect(importContact).toHaveBeenCalledWith("bare@x.it", null, undefined);
  });

  it("ignores the stored syncToken until the extras backfill is done, then flags it", async () => {
    settings.set("contacts_sync_token_acc", "old");
    await syncGoogleContacts("acc");
    expect(list.mock.calls[0][0]).toBeUndefined();
    expect(settings.get("google_contacts_extras_backfill_done_acc")).toBe("1");

    list.mockClear();
    await syncGoogleContacts("acc");
    expect(list.mock.calls[0][0]).toBe("tok2");
  });

  it("does not set the flag when the sync fails", async () => {
    list.mockRejectedValueOnce(new Error("boom"));
    await expect(syncGoogleContacts("acc")).rejects.toThrow("boom");
    expect(settings.get("google_contacts_extras_backfill_done_acc")).toBeUndefined();
  });
});
