import { create } from "zustand";
import { getAllContacts, getContactAvatars, getLearnedNamesFromMessages } from "@/services/db/contacts";
import { getAllAccounts } from "@/services/db/accounts";
import { getAllAliasEmails } from "@/services/db/sendAsAliases";
import { getSetting } from "@/services/db/settings";
import { GRAVATAR_SETTING } from "@/services/contacts/senderAvatars";

interface ContactsState {
  contactsMap: Record<string, string>;
  /** Own addresses (account email, IMAP login, aliases) → the account's image. */
  ownAvatars: Record<string, string>;
  /** Contact images stored in the contacts table. */
  contactAvatars: Record<string, string>;
  /** Sender pictures from gravatar.com (off by default: it sends each address's hash out). */
  gravatarEnabled: boolean;
  loadContacts: () => Promise<void>;
  /** Reload only the picture sources (after an account image or the Gravatar option changes). */
  loadAvatars: () => Promise<void>;
  updateContactInCache: (email: string, displayName: string | null) => void;
}

export const useContactsStore = create<ContactsState>((set, get) => ({
  contactsMap: {},
  ownAvatars: {},
  contactAvatars: {},
  gravatarEnabled: false,

  loadContacts: async () => {
    // Priority (lowest → highest): names learned from message headers,
    // then the user's own account display names, then explicitly stored contacts.
    // The first two are best-effort: a failure there must never prevent the
    // authoritative stored-contact names from loading.
    const map: Record<string, string> = {};
    try {
      Object.assign(map, await getLearnedNamesFromMessages());
    } catch (e) {
      console.error("loadContacts: learned names failed", e);
    }
    try {
      for (const a of await getAllAccounts()) {
        if (a.display_name) map[a.email.toLowerCase()] = a.display_name;
      }
    } catch (e) {
      console.error("loadContacts: account names failed", e);
    }
    // Stored contacts take priority over everything above.
    for (const c of await getAllContacts()) {
      if (c.display_name) map[c.email.toLowerCase()] = c.display_name;
    }
    set({ contactsMap: map });
    await get().loadAvatars().catch((e) => console.error("loadContacts: avatars failed", e));
  },

  loadAvatars: async () => {
    const own: Record<string, string> = {};
    const accounts = await getAllAccounts();
    const byAccount = new Map<string, string>();
    for (const a of accounts) {
      if (!a.avatar_url) continue;
      byAccount.set(a.id, a.avatar_url);
      own[a.email.toLowerCase()] = a.avatar_url;
      const login = a.imap_username?.toLowerCase();
      if (login?.includes("@") && !own[login]) own[login] = a.avatar_url;
    }
    try {
      for (const alias of await getAllAliasEmails()) {
        const url = byAccount.get(alias.account_id);
        const key = alias.email.toLowerCase();
        if (url && !own[key]) own[key] = url;
      }
    } catch (e) {
      console.error("loadAvatars: aliases failed", e);
    }
    const contactAvatars: Record<string, string> = {};
    for (const c of await getContactAvatars()) {
      contactAvatars[c.email.toLowerCase()] = c.avatar_url;
    }
    const gravatarEnabled = (await getSetting(GRAVATAR_SETTING).catch(() => null)) === "true";
    set({ ownAvatars: own, contactAvatars, gravatarEnabled });
  },

  updateContactInCache: (email, displayName) =>
    set((state) => {
      const key = email.toLowerCase();
      if (!displayName) {
        const next = { ...state.contactsMap };
        delete next[key];
        return { contactsMap: next };
      }
      return { contactsMap: { ...state.contactsMap, [key]: displayName } };
    }),
}));
