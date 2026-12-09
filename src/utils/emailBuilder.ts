/**
 * Build an RFC 2822 email message and encode as base64url for the Gmail API.
 */
import { isInternalPlaceholderId } from "@/services/imap/syntheticMessageId";
import { parseAddressList } from "@/utils/emailUtils";
import { isCalendarInvite } from "@/utils/fileTypeHelpers";

export interface EmailAttachment {
  filename: string;
  mimeType: string;
  content: string; // base64-encoded content
}

export interface EmailDraft {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  htmlBody: string;
  inReplyTo?: string;
  references?: string;
  threadId?: string;
  attachments?: EmailAttachment[];
}

function base64UrlEncode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Standard base64 (with padding) of a UTF-8 string. */
function base64Encode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

/** Split a base64 payload into the 76-char lines RFC 2045 requires. */
function chunkBase64(b64: string): string[] {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines;
}

/**
 * Append every item of `items` to `target`. Never `target.push(...items)`: a
 * spread passes each line as a call argument, and a body of a few MB is ~100k
 * 76-char lines, past WebKit's argument limit — "Maximum call stack size
 * exceeded" from the autosave and from Send (which then left the composer stuck
 * on "sending").
 */
function pushAll(target: string[], items: string[]): void {
  for (const item of items) target.push(item);
}

const isAscii = (s: string) => !/[^\x20-\x7e]/.test(s);

/**
 * RFC 2047 encoded-word ("=?UTF-8?B?...?=") for header text that is not pure
 * ASCII. A header carrying raw 8-bit bytes is not a valid RFC 5322 message:
 * Exchange rejects the whole thing with ErrorMimeContentInvalid — which is how
 * an accented attachment name turned a real send into a mail that never left.
 * Encoded words are capped at 75 chars, so the text is split into chunks whose
 * UTF-8 encoding never straddles a character boundary.
 */
function encodeHeaderText(text: string): string {
  if (isAscii(text)) return text;
  const bytes = new TextEncoder().encode(text);
  // 75 - len("=?UTF-8?B?") - len("?=") = 63 base64 chars → 45 source bytes,
  // rounded down to a multiple of 3 so each chunk encodes without padding.
  const maxBytes = 45;
  const words: string[] = [];
  for (let i = 0; i < bytes.length; ) {
    let end = Math.min(i + maxBytes, bytes.length);
    // Never cut inside a multi-byte sequence: back off over continuation bytes.
    while (end > i && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    let binary = "";
    for (let j = i; j < end; j++) binary += String.fromCharCode(bytes[j]!);
    words.push(`=?UTF-8?B?${btoa(binary)}?=`);
    i = end;
  }
  return words.join("\r\n ");
}

/**
 * Encode the display name of a "Name <addr@host>" mailbox, leaving the
 * addr-spec untouched. Bare addresses pass through unchanged.
 */
function encodeAddressHeader(value: string): string {
  // parseAddressList, not split(","): "Avognon, Erwan Steve <e@x>" (Exchange's
  // "Lastname, Firstname") would otherwise emit a bogus "Avognon" recipient and
  // strip the surname from the real one.
  return parseAddressList(value)
    .map(({ name, email }) => {
      if (!name) return email;
      if (isAscii(name)) {
        // Quote names carrying RFC 5322 specials; an encoded word must not be quoted.
        return /[()<>@,;:\\".[\]]/.test(name)
          ? `"${name.replace(/(["\\])/g, "\\$1")}" <${email}>`
          : `${name} <${email}>`;
      }
      return `${encodeHeaderText(name)} <${email}>`;
    })
    .join(", ");
}

/**
 * Filename parameter for Content-Type/Content-Disposition. ASCII names stay as
 * a plain quoted string; anything else also gets the RFC 2231 `filename*` form
 * so the bytes never appear raw in a header.
 */
function encodeFilenameParams(key: string, filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/(["\\])/g, "\\$1");
  if (isAscii(filename)) return `${key}="${ascii}"`;
  const pct = Array.from(new TextEncoder().encode(filename))
    .map((b) =>
      (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ||
      b === 0x2d || b === 0x2e || b === 0x5f
        ? String.fromCharCode(b)
        : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
    )
    .join("");
  return `${key}="${ascii}"; ${key}*=UTF-8''${pct}`;
}

/**
 * Fold a header whose value is a list of whitespace/comma-separated tokens
 * (References, To, Cc) onto continuation lines. RFC 5322 caps a line at 998
 * octets, and a long reply chain's References or a 40-recipient Cc blows past
 * it — the same overflow that made Exchange reject whole messages.
 */
function foldHeader(name: string, value: string): string {
  const single = `${name}: ${value}`;
  if (single.length <= 78) return single;
  const tokens = value.split(/(?<=,)\s+|\s+/).filter(Boolean);
  const out: string[] = [];
  let current = `${name}:`;
  for (const token of tokens) {
    if (current.length + 1 + token.length > 78 && current !== `${name}:`) {
      out.push(current);
      current = ` ${token}`;
    } else {
      current += ` ${token}`;
    }
  }
  out.push(current);
  return out.join("\r\n");
}

/** Wrap a bare Message-ID in the angle brackets RFC 5322 requires. */
function bracketMessageId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed : `<${trimmed}>`;
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

/**
 * The attachment that makes this mail a meeting invite: the first calendar file
 * whose METHOD is REQUEST. Mail clients only offer Accept/Decline when that
 * iCalendar also travels as a `text/calendar; method=REQUEST` part of the
 * multipart/alternative — as a plain attachment a forwarded invite arrives
 * "dead". REPLY/CANCEL files are left alone.
 */
export function findRequestInvite(attachments?: EmailAttachment[]): EmailAttachment | null {
  for (const att of attachments ?? []) {
    if (!isCalendarInvite(att.mimeType, att.filename)) continue;
    let text: string;
    try {
      const binary = atob(att.content.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/"));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      text = new TextDecoder("utf-8").decode(bytes);
    } catch {
      continue;
    }
    if (/^METHOD:REQUEST\s*$/im.test(text)) return att;
  }
  return null;
}

function buildAlternativePart(boundary: string, htmlBody: string, invite?: EmailAttachment | null): string[] {
  const textContent = htmlToPlainText(htmlBody);
  const lines: string[] = [];

  // Both parts are base64'd: the bodies routinely carry accented text, and an
  // 8-bit body with no Content-Transfer-Encoding is not a valid MIME entity.
  // SMTP tolerated it; Exchange/DavMail rejects the message outright.
  lines.push(`--${boundary}`);
  lines.push("Content-Type: text/plain; charset=UTF-8");
  lines.push("Content-Transfer-Encoding: base64");
  lines.push("");
  pushAll(lines, chunkBase64(base64Encode(textContent.replace(/\r?\n/g, "\r\n"))));
  lines.push("");

  lines.push(`--${boundary}`);
  lines.push("Content-Type: text/html; charset=UTF-8");
  lines.push("Content-Transfer-Encoding: base64");
  lines.push("");
  pushAll(lines, chunkBase64(base64Encode(htmlBody.replace(/\r?\n/g, "\r\n"))));
  lines.push("");

  if (invite) {
    // Same bytes as the attached .ics — the organiser's iCalendar is never rewritten.
    lines.push(`--${boundary}`);
    lines.push("Content-Type: text/calendar; charset=UTF-8; method=REQUEST");
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    pushAll(lines, chunkBase64(invite.content.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/")));
    lines.push("");
  }

  lines.push(`--${boundary}--`);
  return lines;
}

interface InlineImage {
  cid: string;
  mimeType: string;
  base64: string;
}

/**
 * Extract base64 data URLs from HTML and replace with cid: references.
 * Returns the modified HTML and extracted inline images.
 *
 * Identical images share ONE part: a signature logo repeated down a quoted chain
 * otherwise became one MIME part per occurrence (251 copies of the same 36 KB
 * logo in one reply).
 */
function extractInlineImages(html: string): { html: string; images: InlineImage[] } {
  const images: InlineImage[] = [];
  const cidByData = new Map<string, string>();
  const processed = html.replace(
    /<img([^>]*)\ssrc="data:([^;]+);base64,([^"]+)"([^>]*)>/g,
    (_match, before: string, mime: string, data: string, after: string) => {
      // Line-wrapped base64 of the same bytes must still collapse to one part.
      const key = `${mime.toLowerCase()};${data.replace(/\s+/g, "")}`;
      let cid = cidByData.get(key);
      if (!cid) {
        cid = `inline_${Date.now()}_${images.length}@melomail`;
        cidByData.set(key, cid);
        images.push({ cid, mimeType: mime, base64: data });
      }
      return `<img${before} src="cid:${cid}"${after}>`;
    },
  );
  return { html: processed, images };
}

/**
 * Generate a unique Message-ID for outgoing emails.
 */
function generateMessageId(from: string): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 10);
  // `from` may be a full mailbox ("Name <addr@domain>") — extract the addr-spec
  // first, or the domain captures the closing ">" and every outgoing Message-ID
  // becomes "<id@domain>>" (double bracket), defeating sent-message dedup.
  const addr = from.match(/<([^>]+)>/)?.[1] ?? from;
  const domain = addr.includes("@") ? addr.split("@")[1]!.trim() : "melomail.local";
  return `<${timestamp}.${random}@${domain}>`;
}

export function buildRawEmail(draft: EmailDraft): string {
  const messageId = generateMessageId(draft.from);
  const lines: string[] = [
    foldHeader("From", encodeAddressHeader(draft.from)),
    foldHeader("To", encodeAddressHeader(draft.to.join(", "))),
  ];

  if (draft.cc && draft.cc.length > 0) {
    lines.push(foldHeader("Cc", encodeAddressHeader(draft.cc.join(", "))));
  }
  if (draft.bcc && draft.bcc.length > 0) {
    lines.push(foldHeader("Bcc", encodeAddressHeader(draft.bcc.join(", "))));
  }

  lines.push(`Date: ${new Date().toUTCString()}`);
  lines.push(`Message-ID: ${messageId}`);
  lines.push(`Subject: ${encodeHeaderText(draft.subject)}`);
  lines.push(`MIME-Version: 1.0`);

  // Messages with no Message-ID header carry an internal placeholder id
  // (`synthetic-...@melo.local`). It identifies the row inside Melo and means
  // nothing to any other mail system, so it must never be published in outgoing
  // threading headers — strip it instead of advertising a fake ancestor.
  // Melo stores Message-IDs bracket-stripped, so both headers have to be
  // re-bracketed here — a bare "id@host" is a syntax error that breaks
  // threading on the recipient's side and gets the message refused by Exchange.
  const inReplyTo = isInternalPlaceholderId(draft.inReplyTo)
    ? undefined
    : draft.inReplyTo
      ? bracketMessageId(draft.inReplyTo)
      : undefined;
  const references = draft.references
    ?.split(/\s+/)
    .filter((id) => id && !isInternalPlaceholderId(id))
    .map(bracketMessageId)
    .join(" ");

  if (inReplyTo) {
    lines.push(`In-Reply-To: ${inReplyTo}`);
  }
  if (references) {
    lines.push(foldHeader("References", references));
  }

  const { html: processedHtml, images: inlineImages } = extractInlineImages(draft.htmlBody);
  const hasAttachments = draft.attachments && draft.attachments.length > 0;
  const invite = findRequestInvite(draft.attachments);
  const hasInlineImages = inlineImages.length > 0;

  if (hasAttachments || hasInlineImages) {
    const mixedBoundary = `----=_Mixed_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const relatedBoundary = `----=_Related_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const altBoundary = `----=_Alt_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    if (hasAttachments) {
      lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
      lines.push("");

      lines.push(`--${mixedBoundary}`);
    }

    if (hasInlineImages) {
      lines.push(`Content-Type: multipart/related; boundary="${relatedBoundary}"`);
      lines.push("");

      lines.push(`--${relatedBoundary}`);
      lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
      lines.push("");
      pushAll(lines, buildAlternativePart(altBoundary, processedHtml, invite));
      lines.push("");

      // Inline image parts
      for (const img of inlineImages) {
        lines.push(`--${relatedBoundary}`);
        lines.push(`Content-Type: ${img.mimeType}`);
        lines.push("Content-Transfer-Encoding: base64");
        lines.push(`Content-ID: <${img.cid}>`);
        lines.push("Content-Disposition: inline");
        lines.push("");
        for (let i = 0; i < img.base64.length; i += 76) {
          lines.push(img.base64.slice(i, i + 76));
        }
        lines.push("");
      }
      lines.push(`--${relatedBoundary}--`);
    } else {
      // No inline images, just alternative
      lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
      lines.push("");
      pushAll(lines, buildAlternativePart(altBoundary, processedHtml, invite));
    }

    if (hasAttachments) {
      lines.push("");
      // Attachment parts
      for (const att of draft.attachments!) {
        lines.push(`--${mixedBoundary}`);
        const contentType = att === invite ? "text/calendar; method=REQUEST" : att.mimeType;
        lines.push(`Content-Type: ${contentType}; ${encodeFilenameParams("name", att.filename)}`);
        lines.push("Content-Transfer-Encoding: base64");
        lines.push(
          `Content-Disposition: attachment; ${encodeFilenameParams("filename", att.filename)}`,
        );
        lines.push("");
        const raw = att.content;
        for (let i = 0; i < raw.length; i += 76) {
          lines.push(raw.slice(i, i + 76));
        }
        lines.push("");
      }
      lines.push(`--${mixedBoundary}--`);
    }
  } else {
    const altBoundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    lines.push("");
    pushAll(lines, buildAlternativePart(altBoundary, processedHtml, invite));
  }

  return base64UrlEncode(lines.join("\r\n"));
}
