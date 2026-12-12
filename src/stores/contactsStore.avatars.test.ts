import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ gravatar: null as string | null }));
vi.mock("@/services/db/accounts", () => ({
  getAllAccounts: vi.fn(async () => [
    { id: "a1", email: "Me@Work.it", avatar_url: "data:image/jpeg;base64,A1", imap_username: "login@work.it" },
    { id: "a2", email: "other@home.it", avatar_url: null, imap_username: null },
  ]),
}));
vi.mock("@/services/db/sendAsAliases", () => ({
  getAllAliasEmails: vi.fn(async () => [
    { account_id: "a1", email: "Sales@Work.it" },
    { account_id: "a2", email: "alias@home.it" },
  ]),
}));
vi.mock("@/services/db/contacts", () => ({
  getAllContacts: vi.fn(async () => []),
  getLearnedNamesFromMessages: vi.fn(async () => ({})),
  getContactAvatars: vi.fn(async () => [{ email: "Friend@X.it", avatar_url: "https://www.gravatar.com/avatar/f" }]),
}));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => h.gravatar) }));

import { useContactsStore } from "./contactsStore";

describe("contactsStore.loadAvatars", () => {
  beforeEach(() => {
    h.gravatar = null;
  });

  it("maps every own address of an account with a picture, and nothing for one without", async () => {
    await useContactsStore.getState().loadAvatars();
    const { ownAvatars, contactAvatars, gravatarEnabled } = useContactsStore.getState();
    expect(ownAvatars).toEqual({
      "me@work.it": "data:image/jpeg;base64,A1",
      "login@work.it": "data:image/jpeg;base64,A1",
      "sales@work.it": "data:image/jpeg;base64,A1",
    });
    expect(contactAvatars).toEqual({ "friend@x.it": "https://www.gravatar.com/avatar/f" });
    expect(gravatarEnabled).toBe(false);
  });

  it("reads the Gravatar option (off unless exactly 'true')", async () => {
    h.gravatar = "true";
    await useContactsStore.getState().loadAvatars();
    expect(useContactsStore.getState().gravatarEnabled).toBe(true);
  });
});
