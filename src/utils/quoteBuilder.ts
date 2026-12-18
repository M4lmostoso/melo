import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";
import { restoreRemoteImages } from "@/utils/imageBlocker";
import { formatAddress } from "@/utils/emailUtils";
import { t } from "@/i18n";

/**
 * Minimal shape a quoted message needs. Accepts both `DbMessage` rows and the
 * lighter objects the context menu builds from thread data.
 */
export interface QuotableMessage {
  from_name: string | null;
  from_address: string | null;
  date: string | number;
  subject?: string | null;
  to_addresses?: string | null;
  cc_addresses?: string | null;
  body_html: string | null;
  body_text: string | null;
}

/**
 * Sender label for the attribution line, HTML-escaped.
 *
 * Goes through {@link formatAddress}, so a display name with an unquoted comma
 * ("Melki, Benjamin") is quoted: without that, the outgoing line read
 * `On 23/09/2026, 10:28, Melki, Benjamin <b@x> wrote:` — four comma-separated
 * fragments that no reader (and no attribution regex) can tell apart.
 */
function quoteSender(msg: QuotableMessage): string {
  const email = msg.from_address ?? "";
  if (!email) return escapeHtml(msg.from_name ?? "Unknown");
  return escapeHtml(formatAddress({ name: msg.from_name ?? null, email }));
}

export const QUOTE_STYLE =
  "border-left:2px solid #ccc;padding-left:12px;margin-left:0;color:#666;margin-bottom:8px";

/**
 * Reply quote: ONLY the message being replied to, in a quoted block introduced
 * by a localized attribution line. Its body already carries the earlier history,
 * so quoting the rest of the thread too re-quoted every message N times — the
 * chain doubled at each reply and a ~13-message thread reached 253 attributions
 * and 11.6 MB, which Exchange refused to send.
 */
export function buildReplyQuote(msg: QuotableMessage | undefined): string {
  if (!msg) return "";
  const date = new Date(msg.date).toLocaleString();
  const body = msg.body_html ? sanitizeHtml(msg.body_html) : escapeHtml(msg.body_text ?? "");
  const attribution = escapeHtml(t("composer.quote.attribution", { date }))
    .replace("{sender}", quoteSender(msg));
  return `<br><br><div style="${QUOTE_STYLE}">${attribution}<br>${body}</div>`;
}

/**
 * Forward quote: ONLY the message being forwarded, under its original headers
 * (localized labels). Like the reply quote, its body already carries the earlier
 * history. It used to append every earlier message of the thread too: a 55-message
 * thread produced ~30 MB of quote (one sent copy alone was 15 MB), which froze the
 * composer while it sanitized and rendered it, and overflowed the stack when the
 * autosave and Send built the MIME message. Remote images are restored so the
 * forwarded copy renders.
 */
export function buildForwardQuote(
  msg: QuotableMessage | undefined,
  opts?: { restoreImages?: boolean },
): string {
  if (!msg) return "";
  const date = new Date(msg.date).toLocaleString();
  const rawHtml = msg.body_html
    ? opts?.restoreImages
      ? restoreRemoteImages(msg.body_html)
      : msg.body_html
    : null;
  const body = rawHtml ? sanitizeHtml(rawHtml) : escapeHtml(msg.body_text ?? "");
  const headers = [
    `${escapeHtml(t("composer.quote.from"))} ${quoteSender(msg)}`,
    `${escapeHtml(t("composer.quote.date"))} ${escapeHtml(date)}`,
    `${escapeHtml(t("composer.quote.subject"))} ${escapeHtml(msg.subject ?? "")}`,
    `${escapeHtml(t("composer.quote.to"))} ${escapeHtml(msg.to_addresses ?? "")}`,
  ];
  // Like Outlook: the Cc line only when the original had Cc recipients.
  if (msg.cc_addresses?.trim()) {
    headers.push(`${escapeHtml(t("composer.quote.cc"))} ${escapeHtml(msg.cc_addresses)}`);
  }
  const fwd = escapeHtml(t("composer.quote.forwardedHeader"));
  return `<br><br>${fwd}<br><br>${headers.join("<br>")}<br><br>${body}`;
}
