import { getGravatarUrl } from "./gravatar";

/**
 * Which picture to show for an address, as pure rules (the store feeds it).
 *
 * 1. One of the user's own addresses (account email, IMAP login, alias) → the
 *    account's image. Local, always on.
 * 2. A contact's stored image. Today those are Gravatar URLs cached by the
 *    contact sidebar, so they count as Gravatar: shown only when the user turned
 *    Gravatar on, because rendering one requests it from gravatar.com.
 * 3. Gravatar on → the Gravatar URL itself (d=404: a miss fails the <img>, and
 *    the caller falls back to the initial).
 * Otherwise null: the initial, as before.
 */
export interface AvatarSources {
  ownAvatars: Record<string, string>;
  contactAvatars: Record<string, string>;
  gravatarEnabled: boolean;
}

export const GRAVATAR_SETTING = "sender_avatars_gravatar";

export function isGravatarUrl(url: string): boolean {
  return /^https:\/\/(www\.|secure\.)?gravatar\.com\//i.test(url);
}

export function resolveSenderAvatar(
  email: string | null | undefined,
  sources: AvatarSources,
): string | null {
  if (!email) return null;
  const key = email.trim().toLowerCase();
  if (!key.includes("@")) return null;
  const own = sources.ownAvatars[key];
  if (own) return own;
  const contact = sources.contactAvatars[key];
  if (contact && (sources.gravatarEnabled || !isGravatarUrl(contact))) return contact;
  if (sources.gravatarEnabled) return getGravatarUrl(key);
  return null;
}

/**
 * URLs that failed to load this session (Gravatar misses, dead links). Kept so
 * a list re-render does not request the same missing picture again.
 */
const failed = new Set<string>();

export function markAvatarFailed(url: string): void {
  failed.add(url);
}

export function hasAvatarFailed(url: string): boolean {
  return failed.has(url);
}
