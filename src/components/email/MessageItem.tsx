import { memo, useState, useRef, useEffect, useMemo, useCallback, forwardRef } from "react";
import { formatFullDate } from "@/utils/date";
import { EmailRenderer } from "./EmailRenderer";
import { InlineAttachmentPreview } from "./InlineAttachmentPreview";
import { AttachmentList, getAttachmentsForMessage } from "./AttachmentList";
import { CalendarInviteWidget } from "./CalendarInviteWidget";
import type { DbMessage } from "@/services/db/messages";
import type { DbAttachment } from "@/services/db/attachments";
import { MailMinus, Reply, ReplyAll, Forward, Trash2, Paperclip, ShieldAlert } from "lucide-react";
import { AuthBadge } from "./AuthBadge";
import { PecSignatureBadge } from "./PecSignatureBadge";
import { AuthWarningBanner } from "./AuthWarningBanner";
import { SenderWarningBanner } from "./SenderWarningBanner";
import { UnconfirmedSendBanner, UnconfirmedSendBadge } from "./UnconfirmedSendBanner";
import { isCalendarInvite } from "@/utils/fileTypeHelpers";
import { base64ToBytes } from "@/utils/fileUtils";
import { useAccountStore } from "@/stores/accountStore";
import { useContactsStore } from "@/stores/contactsStore";
import { parseAddressList, resolveRecipientLabel } from "@/utils/emailUtils";
import { useUIStore } from "@/stores/uiStore";
import { AvatarFace } from "@/components/ui/AvatarFace";
import { ContactChip } from "./ContactChip";
import { t } from "@/i18n";
import { describeUnsubscribeResult, findThreadUnsubscribeTarget } from "@/services/unsubscribe/unsubscribeLinks";
import { useToastStore } from "@/stores/toastStore";

/** Renders an address-list header (To/Cc/Bcc) as comma-separated, hoverable
 *  contact chips. */
function RecipientChips({
  header,
  contactsMap,
}: {
  header: string | null | undefined;
  contactsMap: Record<string, string>;
}) {
  const addrs = parseAddressList(header);
  return (
    <>
      {addrs.map((addr, i) => (
        <span key={`${addr.email}-${i}`}>
          {i > 0 && ", "}
          <ContactChip email={addr.email} name={contactsMap[addr.email.toLowerCase()] || addr.name}>
            {resolveRecipientLabel(addr, contactsMap)}
          </ContactChip>
        </span>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Module-level semaphore — caps concurrent Gmail CID fetches.
// IMAP CIDs use the single-command batch resolver and don't need this.
// ---------------------------------------------------------------------------

/**
 * Tracks IMAP message IDs that we've checked on-demand this session and confirmed
 * have no attachments on the server. Prevents re-fetching on every component mount
 * for messages that truly have no attachments.
 */
const _imapNoAttachmentConfirmed = new Set<string>();

let _imapFetchActive = 0;
const _imapFetchWaiters: Array<() => void> = [];
const IMAP_FETCH_LIMIT = 6;
function _acquireImapSlot(): Promise<void> {
  return new Promise((resolve) => {
    const tryAcquire = () => {
      if (_imapFetchActive < IMAP_FETCH_LIMIT) {
        _imapFetchActive++;
        resolve();
      } else {
        _imapFetchWaiters.push(tryAcquire);
      }
    };
    tryAcquire();
  });
}
function _releaseImapSlot() {
  _imapFetchActive--;
  _imapFetchWaiters.shift()?.();
}

interface MessageItemProps {
  message: DbMessage;
  isLast: boolean;
  blockImages?: boolean | null;
  senderAllowlisted?: boolean;
  accountId?: string;
  threadId?: string;
  isSpam?: boolean;
  focused?: boolean;
  onSelect?: (messageId: string) => void;
  onNeedBody?: () => Promise<void>;
  onContextMenu?: (e: React.MouseEvent) => void;
  onReply?: () => void;
  onReplyAll?: () => void;
  onForward?: () => void;
  onDelete?: () => void;
  onMarkRead?: () => void;
}

export const MessageItem = memo(forwardRef<HTMLDivElement, MessageItemProps>(function MessageItem({ message, isLast, blockImages, senderAllowlisted, accountId, threadId, isSpam, focused, onSelect, onNeedBody, onContextMenu, onReply, onReplyAll, onForward, onDelete, onMarkRead }, ref) {
  const [expanded, setExpanded] = useState(isLast);
  const wasUnreadRef = useRef(message.is_read === 0);
  const [attachments, setAttachments] = useState<DbAttachment[]>([]);
  const [authBannerDismissed, setAuthBannerDismissed] = useState(false);
  const [cidMap, setCidMap] = useState<Map<string, string>>(new Map());
  const [cidFailed, setCidFailed] = useState<Set<string>>(new Set());
  const attachmentsLoadedRef = useRef(false);
  const readTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const observerContainerRef = useRef<HTMLDivElement>(null);
  const account = useAccountStore((s) => s.accounts.find((a) => a.id === (accountId ?? message.account_id)));
  const markAsReadBehavior = useUIStore((s) => s.markAsReadBehavior);

  const mergedRef = useCallback((el: HTMLDivElement | null) => {
    (observerContainerRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = el;
  }, [ref]);

  const resolveCidImages = async (atts: DbAttachment[]) => {
    const html = message.body_html;
    if (!html || !/\bcid:/i.test(html)) return;

    const cidAtts = atts.filter(
      (a) => a.content_id && (a.gmail_attachment_id || a.imap_part_id) &&
        new RegExp(`cid:${escapeCid(a.content_id)}`, "i").test(html),
    );
    if (cidAtts.length === 0) return;

    try {
      // IMAP batch path: one Rust command for all uncached IMAP CIDs.
      // Binary data stays in Rust → disk; JS receives only file paths.
      // Single tokio task → same jemalloc arena → no MADV_FREE accumulation.
      const imapUncached = cidAtts.filter((a) => a.imap_part_id && !a.local_path);
      if (imapUncached.length > 0) {
        try {
          const { resolveImapCidImages } = await import(
            "@/services/imap/imapCidResolver"
          );
          const pathMap = await resolveImapCidImages(
            message.account_id,
            message.id,
            imapUncached,
          );
          for (const att of imapUncached) {
            const resolved = pathMap.get(att.id);
            if (resolved) att.local_path = resolved;
          }
        } catch {
          // Non-fatal — images will show placeholders below.
        }
      }

      // Resolve appDataDir once — it's an async IPC call, do it outside the map.
      const [{ convertFileSrc }, { appDataDir }] = await Promise.all([
        import("@tauri-apps/api/core"),
        import("@tauri-apps/api/path"),
      ]);
      const baseDir = await appDataDir();
      const sep = baseDir.endsWith("/") ? "" : "/";

      const [{ getEmailProvider }, { cacheAttachment }] = await Promise.all([
        import("@/services/email/providerFactory"),
        import("@/services/attachments/cacheManager"),
      ]);

      const results = await Promise.all(cidAtts.map(async (att) => {
        const cidKey = att.content_id!.replace(/[<>]/g, "").trim();

        // Fast path: file already on disk → WebKit native IO, zero JS heap alloc.
        if (att.local_path) {
          return {
            cidKey,
            dataUri: convertFileSrc(`${baseDir}${sep}${att.local_path}`),
          };
        }

        // IMAP attachments MUST NOT reach `provider.fetchAttachment` here.
        // For IMAP that call hits `imap_fetch_attachment` Rust command which uses
        // `BODY.PEEK[part_id]` — and DavMail (Exchange/EWS → IMAP gateway) mangles
        // that response, sending async-imap's parser into an unbounded buffer loop
        // (32 GB RSS in seconds). The only sanctioned IMAP CID path is the batch
        // resolver above, which uses BODY.PEEK[] + mail-parser. If we got here for
        // an IMAP attachment, the batch resolver already failed or didn't set
        // local_path — fall back to a placeholder instead of triggering the crash.
        if (att.imap_part_id) {
          return { cidKey, dataUri: null as string | null };
        }

        // Gmail-only path: provider.fetchAttachment here is the Gmail HTTPS API,
        // not IMAP. Safe to call.
        const attachmentId = att.gmail_attachment_id!;
        await _acquireImapSlot();
        try {
          const provider = await getEmailProvider(message.account_id);
          let result;
          try {
            result = await provider.fetchAttachment(message.id, attachmentId);
          } catch {
            try {
              result = await provider.fetchAttachment(message.id, attachmentId);
            } catch {
              return { cidKey, dataUri: null as string | null };
            }
          }
          const base64 = result.data.includes("-") || result.data.includes("_")
            ? result.data.replace(/-/g, "+").replace(/_/g, "/")
            : result.data;
          const relPath = await cacheAttachment(att.id, await base64ToBytes(base64));
          return {
            cidKey,
            dataUri: convertFileSrc(`${baseDir}${sep}${relPath}`),
          };
        } finally {
          _releaseImapSlot();
        }
      }));

      const newMap = new Map<string, string>();
      const failed: string[] = [];
      for (const { cidKey, dataUri } of results) {
        if (dataUri) newMap.set(cidKey, dataUri);
        else failed.push(cidKey);
      }

      if (newMap.size > 0) setCidMap(newMap);
      if (failed.length > 0) setCidFailed(new Set(failed));
    } catch {
      // Silently fall back to placeholders for any unexpected failure.
    }
  };

  const loadAttachments = async () => {
    if (attachmentsLoadedRef.current) return;
    attachmentsLoadedRef.current = true;
    try {
      const atts = await getAttachmentsForMessage(message.account_id, message.id);
      if (atts.length > 0) {
        setAttachments(atts);
        resolveCidImages(atts);
        return;
      }

      // No attachment rows in DB. If this is an IMAP message (has imap_uid),
      // the message may have been stored before the fix that populates attachment
      // metadata locally. Do a one-time on-demand fetch from the IMAP server to
      // get the real attachment list, persist it to DB, and update the UI.
      if (
        message.imap_uid != null &&
        message.imap_folder != null &&
        !_imapNoAttachmentConfirmed.has(message.id)
      ) {
        try {
          await _acquireImapSlot();
          let parsed;
          try {
            const { getEmailProvider } = await import("@/services/email/providerFactory");
            const provider = await getEmailProvider(message.account_id);
            parsed = await provider.fetchMessage(message.id);
          } finally {
            _releaseImapSlot();
          }

          if (parsed.attachments.length > 0) {
            const { upsertAttachment } = await import("@/services/db/attachments");
            for (const att of parsed.attachments) {
              await upsertAttachment({
                id: `${message.id}_${att.gmailAttachmentId}`,
                messageId: message.id,
                accountId: message.account_id,
                filename: att.filename,
                mimeType: att.mimeType,
                size: att.size,
                gmailAttachmentId: null,
                imapPartId: att.gmailAttachmentId,
                contentId: att.contentId,
                isInline: att.isInline,
              });
            }
            const fresh = await getAttachmentsForMessage(message.account_id, message.id);
            setAttachments(fresh);
            resolveCidImages(fresh);
          } else {
            _imapNoAttachmentConfirmed.add(message.id);
          }
        } catch {
          // Non-critical — show no attachments if fetch fails
        }
      }
    } catch {
      // Non-critical — just show no attachments
    }
  };

  // Load attachments for initially-expanded (last) message on mount. Also trigger an
  // on-demand body fetch when this auto-expanded message was stored without a usable
  // body (oversized-body case) — handleToggle never runs for the initially-open one.
  useEffect(() => {
    if (isLast) {
      loadAttachments();
      if (needsBodyFetch(message)) onNeedBody?.();
    }
  }, [isLast]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-expand when focused via keyboard navigation
  useEffect(() => {
    if (focused) {
      onSelect?.(message.id);
      if (!expanded) {
        setExpanded(true);
        loadAttachments();
      }
    }
  }, [focused, message.id, onSelect]); // eslint-disable-line react-hooks/exhaustive-deps

  // Per-message read tracking: mark as read when visible in viewport for configured duration
  useEffect(() => {
    if (!onMarkRead || message.is_read === 1 || markAsReadBehavior === "manual" || !expanded) return;
    const el = observerContainerRef.current;
    if (!el) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          const delay = markAsReadBehavior === "2s" ? 2000 : 0;
          readTimerRef.current = setTimeout(() => {
            observer.disconnect();
            onMarkRead();
          }, delay);
        } else {
          if (readTimerRef.current !== null) {
            clearTimeout(readTimerRef.current);
            readTimerRef.current = null;
          }
        }
      },
      { threshold: 0.1 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (readTimerRef.current !== null) {
        clearTimeout(readTimerRef.current);
        readTimerRef.current = null;
      }
    };
  }, [message.is_read, markAsReadBehavior, onMarkRead, expanded]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleToggle = async () => {
    const willExpand = !expanded;
    if (willExpand && needsBodyFetch(message)) {
      await onNeedBody?.();
    }
    setExpanded(willExpand);
    if (willExpand) {
      loadAttachments();
      onSelect?.(message.id);
    }
  };

  const calendarAttachment = useMemo(
    () => attachments.find((a) => isCalendarInvite(a.mime_type, a.filename)),
    [attachments],
  );

  // Scan HTML body for cid: references — these images are already rendered inline
  const referencedCids = useMemo(() => {
    const cids = new Set<string>();
    if (!message.body_html) return cids;
    const regex = /\bcid:([^"'\s)]+)/gi;
    let m;
    while ((m = regex.exec(message.body_html)) !== null) {
      cids.add(m[1]!);
    }
    return cids;
  }, [message.body_html]);

  const contactsMap = useContactsStore((s) => s.contactsMap);
  const fromContactName =
    (message.from_address && contactsMap[message.from_address.toLowerCase()]) ||
    message.from_name ||
    null;
  const fromDisplay = fromContactName || message.from_address || t("messageItem.unknown");

  const showUnread = wasUnreadRef.current && !expanded;

  const hasActions = !!(onReply || onReplyAll || onForward || onDelete);

  return (
    <div
      ref={mergedRef}
      className={`border-b border-border-secondary last:border-b-0 border-l-2 transition-colors group
        cards:mx-4 cards:my-2 cards:rounded-xl cards:border-y cards:border-r cards:border-y-border-primary cards:border-r-border-primary cards:overflow-hidden cards:shadow-(--card-shadow)
        ${showUnread ? "border-l-accent" : "border-l-transparent cards:border-l-border-primary"}
        ${isSpam ? "bg-warning/8 dark:bg-warning/10" : "cards:bg-bg-primary"}
        ${focused ? "ring-2 ring-inset ring-accent/50" : ""}`}
      onContextMenu={onContextMenu}
    >
      {/* Header — always visible, click to expand/collapse */}
      <div className="relative">
        <button
          onClick={handleToggle}
          className="w-full text-left px-4 py-3 hover:bg-bg-hover transition-colors"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <div className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 overflow-hidden text-xs font-medium transition-colors
                ${showUnread ? "bg-accent text-white" : "bg-accent/20 text-accent"}`}>
                <AvatarFace email={message.from_address} initial={fromDisplay[0]?.toUpperCase() ?? "?"} />
              </div>
              <div className="min-w-0">
                <span className={`text-sm truncate flex items-center gap-1 transition-all
                  ${showUnread ? "font-semibold text-text-primary" : "font-medium text-text-primary"}`}>
                  {message.from_address ? (
                    <ContactChip email={message.from_address} name={fromContactName}>
                      {fromDisplay}
                    </ContactChip>
                  ) : (
                    fromDisplay
                  )}
                  <AuthBadge authResults={message.auth_results} fromAddress={message.from_address} />
                  <PecSignatureBadge message={message} account={account} opened={expanded} />
                  {message.send_unconfirmed === 1 && <UnconfirmedSendBadge />}
                  {message.is_spam === 1 && (
                    <span
                      title={t("messageItem.spamBadgeTitle")}
                      className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded bg-danger/15 text-danger text-[10px] font-medium align-middle"
                    >
                      <ShieldAlert size={10} />
                      {t("messageItem.spamBadge")}
                    </span>
                  )}
                </span>
                {!expanded && (
                  <span className="text-xs text-text-tertiary truncate block">
                    {message.snippet}
                  </span>
                )}
              </div>
            </div>
            <div className={`flex items-center gap-1.5 shrink-0 ml-2 ${hasActions ? "group-hover:invisible" : ""}`}>
              {!!message.has_attachments && (
                <span className="text-text-tertiary" title={t("threadCard.hasAttachments")}>
                  <Paperclip size={12} />
                </span>
              )}
              <span className="text-xs text-text-tertiary whitespace-nowrap">
                {formatFullDate(message.date)}
              </span>
            </div>
          </div>
        {expanded && (
          <div className="mt-1 text-xs text-text-tertiary space-y-0.5">
            {message.to_addresses && (
              <div><span className="text-text-secondary">{t("messageItem.to")}</span> <RecipientChips header={message.to_addresses} contactsMap={contactsMap} /></div>
            )}
            {message.cc_addresses && (
              <div><span className="text-text-secondary">{t("messageItem.cc")}</span> <RecipientChips header={message.cc_addresses} contactsMap={contactsMap} /></div>
            )}
            {message.bcc_addresses && message.from_address?.toLowerCase() === account?.email.toLowerCase() && (
              <div><span className="text-text-secondary">{t("messageItem.bcc")}</span> <RecipientChips header={message.bcc_addresses} contactsMap={contactsMap} /></div>
            )}
          </div>
        )}
      </button>

      {/* Per-message action buttons — visible on hover, overlaid over date */}
      {hasActions && (
        <div className="hidden group-hover:flex absolute top-3 right-4 items-center gap-0.5 bg-bg-primary/90 rounded-md shadow-sm border border-border-secondary px-0.5 py-0.5 z-10">
          {onReplyAll && (
            <button
              onClick={(e) => { e.stopPropagation(); onReplyAll(); }}
              className="p-1 rounded hover:bg-bg-hover text-text-secondary hover:text-text-primary transition-colors"
              title={t("actionBar.replyAll")}
            >
              <ReplyAll size={13} />
            </button>
          )}
          {onReply && (
            <button
              onClick={(e) => { e.stopPropagation(); onReply(); }}
              className="p-1 rounded hover:bg-bg-hover text-text-secondary hover:text-text-primary transition-colors"
              title={t("actionBar.reply")}
            >
              <Reply size={13} />
            </button>
          )}
          {onForward && (
            <button
              onClick={(e) => { e.stopPropagation(); onForward(); }}
              className="p-1 rounded hover:bg-bg-hover text-text-secondary hover:text-text-primary transition-colors"
              title={t("actionBar.forward")}
            >
              <Forward size={13} />
            </button>
          )}
          {onDelete && (
            <button
              onClick={(e) => { e.stopPropagation(); onDelete(); }}
              className="p-1 rounded hover:bg-danger/10 text-text-secondary hover:text-danger transition-colors"
              title={t("actionBar.deleteMessage")}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      )}
      </div>

      {/* Body — shown when expanded and image setting resolved */}
      {expanded && (
        <div className="px-4 pb-4">
          {message.send_unconfirmed === 1 && <UnconfirmedSendBanner />}

          {!authBannerDismissed && (
            <AuthWarningBanner
              authResults={message.auth_results}
              senderAddress={message.from_address}
              onDismiss={() => setAuthBannerDismissed(true)}
            />
          )}

          <SenderWarningBanner
            accountId={accountId ?? message.account_id}
            fromName={message.from_name}
            fromAddress={message.from_address}
          />

          <UnsubscribeLink
            message={message}
            ownEmail={account?.email ?? null}
            isSpam={!!isSpam}
            accountId={accountId ?? message.account_id}
            threadId={threadId ?? message.thread_id}
          />

          {calendarAttachment && account && (
            <CalendarInviteWidget
              attachment={calendarAttachment}
              messageId={message.id}
              threadId={threadId ?? message.thread_id}
              account={account}
            />
          )}

          {blockImages != null ? (
            <EmailRenderer
              key={message.id}
              messageId={message.id}
              html={message.body_html}
              text={message.body_text}
              blockImages={blockImages}
              senderAddress={message.from_address}
              accountId={message.account_id}
              senderAllowlisted={senderAllowlisted}
              cidMap={cidMap}
              cidFailed={cidFailed}
            />
          ) : (
            <div className="py-8 text-center text-text-tertiary text-sm">{t("messageItem.loading")}</div>
          )}

          <InlineAttachmentPreview
            attachments={attachments}
            referencedCids={referencedCids}
            onAttachmentClick={() => {}}
          />

          <AttachmentList
            attachments={calendarAttachment ? attachments.filter((a) => a.id !== calendarAttachment.id) : attachments}
            referencedCids={referencedCids}
          />
        </div>
      )}
    </div>
  );
}));

function escapeCid(cid: string): string {
  return cid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Above this raw message size, Gmail's format=full stops inlining the body in
// body.data and serves it via attachmentId instead, so the sync stored a NULL
// body_html (the message renders as plain text or, if text was dropped too, empty).
// The 13:19 message in the reference thread was 1.43 MB and inlined fine; everything
// above ~1.5 MB lost its HTML — hence a conservative 1.5 MB gate.
const OVERSIZED_BODY_RAW_SIZE = 1_500_000;

/**
 * Whether expanding this message should trigger an on-demand body fetch. Fires when:
 *   • the row has no body at all (body_html AND body_text null), or
 *   • the HTML body is missing on a large message — the oversized-body case where
 *     Gmail served the part via attachmentId and the sync couldn't inline it.
 * A genuinely small text-only email (body_html null, modest raw_size) is NOT re-fetched.
 */
function needsBodyFetch(message: DbMessage): boolean {
  if (message.body_html === null && message.body_text === null) return true;
  return message.body_html === null && (message.raw_size ?? 0) > OVERSIZED_BODY_RAW_SIZE;
}

export function parseUnsubscribeUrl(header: string): string | null {
  // Prefer https URL over mailto
  const httpMatch = header.match(/<(https?:\/\/[^>]+)>/);
  if (httpMatch?.[1]) return httpMatch[1];
  const mailtoMatch = header.match(/<(mailto:[^>]+)>/);
  if (mailtoMatch?.[1]) return mailtoMatch[1];
  return null;
}

/**
 * Unsubscribe banner for one message: through its List-Unsubscribe header, or —
 * when it has none — through a clear opt-out link in its own body (opened in
 * the browser). Rendered only for expanded messages, so the body scan runs once
 * per message actually being read.
 */
function UnsubscribeLink({
  message,
  ownEmail,
  isSpam,
  accountId,
  threadId,
}: {
  message: DbMessage;
  ownEmail: string | null;
  isSpam: boolean;
  accountId: string;
  threadId: string;
}) {
  const target = useMemo(
    () => findThreadUnsubscribeTarget([message], { ownEmail, isSpam }),
    [message, ownEmail, isSpam],
  );
  const header = target?.message.list_unsubscribe ?? null;
  const bodyLink = target?.bodyLink ?? null;
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "failed">("idle");
  if (header ? !parseUnsubscribeUrl(header) : !bodyLink) return null;

  const handleClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setStatus("loading");
    try {
      const { executeUnsubscribe } = await import("@/services/unsubscribe/unsubscribeManager");
      const result = await executeUnsubscribe(
        accountId,
        threadId,
        message.from_address ?? "unknown",
        message.from_name,
        header,
        message.list_unsubscribe_post,
        { bodyLink },
      );
      setStatus(result.success ? "done" : "failed");
      if (bodyLink && result.success) {
        // The page opened in the browser — say so, the opt-out isn't done yet.
        const { kind, message: text } = describeUnsubscribeResult(
          result,
          message.from_name ?? message.from_address ?? "",
        );
        useToastStore.getState().showToast(kind, text);
      }
    } catch (err) {
      console.error("Failed to unsubscribe:", err);
      setStatus("failed");
    }
  };

  return (
    <button
      onClick={handleClick}
      disabled={status === "loading" || status === "done"}
      className={`flex items-center gap-1 text-xs mb-2 transition-colors ${
        status === "done"
          ? "text-success"
          : status === "failed"
            ? "text-danger"
            : "text-text-tertiary hover:text-text-secondary"
      }`}
    >
      <MailMinus size={12} />
      {status === "loading" && t("messageItem.unsubscribing")}
      {status === "done" && t("messageItem.unsubscribed")}
      {status === "failed" && t("messageItem.unsubscribeFailed")}
      {status === "idle" && (bodyLink ? t("messageItem.unsubscribeBodyLink") : t("messageItem.unsubscribe"))}
    </button>
  );
}

