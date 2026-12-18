/**
 * Plain text of an HTML body, for `SpellCheck`'s `getHintText` (the language
 * hint taken from the message being replied to). Null when there is no text.
 */
export function htmlToHintText(html: string | null | undefined): string | null {
  if (!html) return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const text = doc.body?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  return text || null;
}
