import { invoke } from '@tauri-apps/api/core';
import type { PecVerdict } from '../pec/pecVerification';

// ---------- IMAP types ----------

export interface ImapConfig {
  host: string;
  port: number;
  security: 'tls' | 'starttls' | 'none';
  username: string;
  password: string; // plaintext password or OAuth2 access token
  auth_method: 'password' | 'oauth2';
  accept_invalid_certs?: boolean;
  /** The account's own address — lets Rust tell our server's Authentication-Results from a sender's. */
  account_email?: string;
}

export interface ImapFolder {
  path: string;       // decoded UTF-8 display name
  raw_path: string;   // original modified UTF-7 path for IMAP commands
  name: string;       // decoded display name (last segment)
  delimiter: string;
  special_use: string | null;
  exists: number;
  unseen: number;
  parent_path: string | null;  // decoded UTF-8 path of the parent, null for root-level
  has_children: boolean;       // true if at least one direct child exists
}

/**
 * Lightweight message returned by imap_fetch_messages_buffered.
 * body_html AND body_text are both absent — Rust intercepts them into BodyCache
 * and writes them directly to SQLite via imap_flush_bodies (awaited after each batch).
 * snippet (first 200 chars of plain text) IS included for AI urgency scoring.
 */
export interface ImapMessageMeta {
  uid: number;
  folder: string;
  message_id: string | null;
  in_reply_to: string | null;
  references: string | null;
  from_address: string | null;
  from_name: string | null;
  to_addresses: string | null;
  cc_addresses: string | null;
  bcc_addresses: string | null;
  reply_to: string | null;
  subject: string | null;
  date: number;
  is_read: boolean;
  is_starred: boolean;
  is_draft: boolean;
  snippet: string | null;
  raw_size: number;
  list_unsubscribe: string | null;
  list_unsubscribe_post: string | null;
  auth_results: string | null;
  attachments: ImapAttachment[];
}

/** Full message — only used for on-demand body fetch (open message). */
export interface ImapMessage extends ImapMessageMeta {
  body_html: string | null;
  body_text: string | null;
}

export interface ImapFetchResultMeta {
  messages: ImapMessageMeta[];
  folder_status: ImapFolderStatus;
}

export interface ImapAttachment {
  part_id: string;
  filename: string;
  mime_type: string;
  size: number;
  content_id: string | null;
  is_inline: boolean;
}

export interface ImapFolderStatus {
  uidvalidity: number;
  uidnext: number;
  exists: number;
  unseen: number;
  highest_modseq: number | null;
}

export interface ImapFetchResult {
  messages: ImapMessage[];
  folder_status: ImapFolderStatus;
}

// ---------- Folder search result (lightweight: UIDs + status only) ----------

export interface ImapFolderSearchResult {
  uids: number[];
  folder_status: ImapFolderStatus;
}

// ---------- Folder sync result (single-connection search + fetch) ----------

export interface ImapFolderSyncResult {
  uids: number[];
  messages: ImapMessage[];
  folder_status: ImapFolderStatus;
}

// ---------- Delta check types ----------

export interface DeltaCheckRequest {
  folder: string;
  last_uid: number;
  uidvalidity: number;
  /** Unix timestamp of the last successful sync; used as SINCE-date fallback for DavMail/Exchange. */
  last_sync_at: number | null;
}

export interface DeltaCheckResult {
  folder: string;
  uidvalidity: number;
  new_uids: number[];
  uidvalidity_changed: boolean;
}

// ---------- SMTP types ----------

export interface SmtpConfig {
  host: string;
  port: number;
  security: 'tls' | 'starttls' | 'none';
  username: string;
  password: string;
  auth_method: 'password' | 'oauth2';
  accept_invalid_certs?: boolean;
}

export interface SmtpSendResult {
  success: boolean;
  message: string;
}

// ---------- IMAP commands ----------

/**
 * Test IMAP connectivity: connect, authenticate, list folders, logout.
 * Returns a success message string.
 */
export async function imapTestConnection(config: ImapConfig): Promise<string> {
  return invoke<string>('imap_test_connection', { config });
}

/**
 * List all IMAP folders/mailboxes on the server.
 */
export async function imapListFolders(config: ImapConfig): Promise<ImapFolder[]> {
  return invoke<ImapFolder[]>('imap_list_folders', { config });
}

/** Create a new IMAP mailbox. */
export async function imapCreateFolder(config: ImapConfig, folderPath: string): Promise<void> {
  return invoke<void>('imap_create_folder', { config, folderPath });
}

/** Rename an existing IMAP mailbox. */
export async function imapRenameFolder(
  config: ImapConfig,
  oldPath: string,
  newPath: string,
): Promise<void> {
  return invoke<void>('imap_rename_folder', { config, oldPath, newPath });
}

/** Delete an IMAP mailbox. */
export async function imapDeleteFolder(config: ImapConfig, folderPath: string): Promise<void> {
  return invoke<void>('imap_delete_folder', { config, folderPath });
}

/**
 * Fetch messages from a folder by UID list.
 * Returns parsed messages along with folder status metadata.
 * NOTE: prefer imapFetchMessagesBuffered for sync — it avoids body_html crossing IPC.
 */
export async function imapFetchMessages(
  config: ImapConfig,
  folder: string,
  uids: number[]
): Promise<ImapFetchResult> {
  return invoke<ImapFetchResult>('imap_fetch_messages', { config, folder, uids });
}

/**
 * Fetch messages for sync: like imapFetchMessages but body_html is intercepted by Rust
 * and stored in a BodyCache (never serialised through WebKit). Returns ImapFetchResultMeta
 * (all header fields + body_text, no body_html). Call imapFlushBodies after writing
 * the metadata rows to DB to have Rust write the HTML directly to SQLite.
 */
export async function imapFetchMessagesBuffered(
  config: ImapConfig,
  folder: string,
  uids: number[]
): Promise<ImapFetchResultMeta> {
  return invoke<ImapFetchResultMeta>('imap_fetch_messages_buffered', { config, folder, uids });
}

/**
 * Drain body_html entries for the given (folder, uid) pairs from Rust's BodyCache
 * and write them directly to SQLite — bypassing the IPC bridge entirely.
 * Must be called after the corresponding message rows exist in DB.
 * Returns the count of rows updated.
 */
export async function imapFlushBodies(
  accountId: string,
  folder: string,
  uids: number[]
): Promise<number> {
  return invoke<number>('imap_flush_bodies', { accountId, folder, uids });
}

/**
 * Get UIDs of messages newer than `sinceUid` in the given folder.
 */
export async function imapFetchNewUids(
  config: ImapConfig,
  folder: string,
  sinceUid: number
): Promise<number[]> {
  return invoke<number[]>('imap_fetch_new_uids', { config, folder, sinceUid });
}

/**
 * UIDs in `folder` whose RFC Message-ID matches `messageId` (bare id, no brackets).
 * Send-retry guard: proves whether a message the SMTP layer reported as failed
 * actually reached the server.
 */
export async function imapSearchMessageId(
  config: ImapConfig,
  folder: string,
  messageId: string,
): Promise<number[]> {
  return invoke<number[]>('imap_search_message_id', { config, folder, messageId });
}

/**
 * Search for all UIDs in a folder using UID SEARCH ALL.
 * Returns real UIDs — avoids the sparse UID gap problem with generateUidRange.
 */
export async function imapSearchAllUids(
  config: ImapConfig,
  folder: string
): Promise<number[]> {
  return invoke<number[]>('imap_search_all_uids', { config, folder });
}

/**
 * Authoritative folder enumeration over a FRESH raw connection. Prefer this over
 * imapSearchAllUids for reconciliation: the pooled async-imap UID SEARCH can
 * silently return a truncated set on DavMail/Exchange, hiding messages forever.
 */
export async function imapRawSearchAllUids(
  config: ImapConfig,
  folder: string
): Promise<number[]> {
  return invoke<number[]>('imap_raw_search_uids', { config, folder });
}

export async function imapCheckSeenUids(
  config: ImapConfig,
  folder: string,
  uids: number[]
): Promise<number[]> {
  return invoke<number[]>('imap_check_seen_uids', { config, folder, uids });
}

/**
 * Fetch a single message with full body by UID.
 */
export async function imapFetchMessageBody(
  config: ImapConfig,
  folder: string,
  uid: number
): Promise<ImapMessage> {
  return invoke<ImapMessage>('imap_fetch_message_body', { config, folder, uid });
}

/**
 * Set or remove flags on messages.
 * @param flags - Flag names (e.g. "Seen", "Flagged", "Draft"). Backslash prefix is added automatically.
 * @param add - true to add flags, false to remove them.
 */
export async function imapSetFlags(
  config: ImapConfig,
  folder: string,
  uids: number[],
  flags: string[],
  add: boolean
): Promise<void> {
  return invoke<void>('imap_set_flags', { config, folder, uids, flags, add });
}

/**
 * Move messages from one folder to another.
 * Uses MOVE extension if available, falls back to COPY+DELETE.
 */
export async function imapMoveMessages(
  config: ImapConfig,
  folder: string,
  uids: number[],
  destination: string
): Promise<void> {
  return invoke<void>('imap_move_messages', { config, folder, uids, destination });
}

/**
 * Permanently delete messages (flag as Deleted + EXPUNGE).
 */
export async function imapDeleteMessages(
  config: ImapConfig,
  folder: string,
  uids: number[]
): Promise<void> {
  return invoke<void>('imap_delete_messages', { config, folder, uids });
}

const IMAP_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

/**
 * Format an epoch-millis timestamp as an IMAP date-time (RFC 3501), unquoted:
 * `"01-Feb-2024 09:15:00 +0100"`. Rust adds the quotes.
 *
 * Returns null for missing/invalid input so callers can simply omit the
 * INTERNALDATE and let the server stamp the append time.
 */
export function toImapInternalDate(epochMs: number | null | undefined): string | null {
  if (epochMs == null || !Number.isFinite(epochMs)) return null;
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  // Local time + the local UTC offset: the instant is what matters, and this
  // avoids a message received at 00:30 showing up on the previous day.
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  const day = pad(d.getDate());
  const month = IMAP_MONTHS[d.getMonth()];
  return (
    `${day}-${month}-${d.getFullYear()} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ` +
    `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
  );
}

/**
 * Append a raw message to a folder (for saving sent mail or drafts).
 * @param rawMessage - The full email message encoded as base64url.
 * @param flags - Optional IMAP flags string (e.g. "(\\Seen)" or "(\\Draft)").
 * @param internalDate - Optional IMAP date-time (see `toImapInternalDate`). Omit
 *   for messages that are genuinely new (sent copies, drafts); pass the original
 *   date when copying an existing message, or the server dates it "now".
 */
export async function imapAppendMessage(
  config: ImapConfig,
  folder: string,
  rawMessage: string,
  flags?: string,
  internalDate?: string | null
): Promise<number> {
  return invoke<number>('imap_append_message', {
    config,
    folder,
    flags: flags ?? null,
    internalDate: internalDate ?? null,
    rawMessage,
  });
}

/**
 * Get folder status (UIDVALIDITY, UIDNEXT, message count, unseen count).
 */
export async function imapGetFolderStatus(
  config: ImapConfig,
  folder: string
): Promise<ImapFolderStatus> {
  return invoke<ImapFolderStatus>('imap_get_folder_status', { config, folder });
}

/**
 * Fetch a specific MIME part (attachment) by UID and part ID.
 * Returns the attachment data as a base64-encoded string.
 */
export async function imapFetchAttachment(
  config: ImapConfig,
  folder: string,
  uid: number,
  partId: string
): Promise<string> {
  return invoke<string>('imap_fetch_attachment', { config, folder, uid, partId });
}

/**
 * Fetch an IMAP attachment and write it directly to a user-chosen path.
 * Binary data stays entirely in Rust — never crosses the WKWebView IPC bridge.
 * Emits `attachment-download-progress` Tauri events during download.
 */
export async function imapDownloadAttachmentToPath(
  config: ImapConfig,
  folder: string,
  uid: number,
  partId: string,
  destPath: string,
  attachmentId: string,
  totalSize: number,
): Promise<void> {
  return invoke<void>('imap_download_attachment_to_path', {
    config, folder, uid, partId, destPath, attachmentId, totalSize,
  });
}

/** One attachment to write to disk in a batch download. */
export interface AttachmentDownloadRequest {
  messageId: string;
  partId: string;
  destPath: string;
  /** Attachment row id — keys the `attachment-download-progress` event. */
  dbId: string;
}

/** Per-file outcome from {@link imapBatchDownloadAttachments}. */
export interface AttachmentDownloadResult {
  dbId: string;
  ok: boolean;
  error: string | null;
}

/**
 * Download many IMAP attachments, fetching each distinct message only ONCE.
 *
 * Requests are grouped by `messageId` in Rust and served with a single
 * `BODY.PEEK[]` fetch per message, all parts sliced out locally. This avoids the
 * per-part `BODY.PEEK[part_id]` fetch that DavMail mangles into a near-full
 * message transfer (which made an N-attachment email download ~N × the message).
 * Binary data stays in Rust — JS receives only per-file ok/error.
 */
export async function imapBatchDownloadAttachments(
  config: ImapConfig,
  requests: AttachmentDownloadRequest[],
): Promise<AttachmentDownloadResult[]> {
  return invoke<AttachmentDownloadResult[]>('imap_batch_download_attachments', { config, requests });
}

/**
 * Fetch the raw RFC822 source of a single message by UID.
 * Returns the full message as a UTF-8 string.
 */
export async function imapFetchRawMessage(
  config: ImapConfig,
  folder: string,
  uid: number
): Promise<string> {
  return invoke<string>('imap_fetch_raw_message', { config, folder, uid });
}

/**
 * Fetch the raw RFC822 source of a single message by UID, base64url-encoded.
 *
 * Uses the raw-TCP path in Rust: unlike `imapFetchRawMessage` it does not go
 * through the async-imap parser (which loops and exhausts RAM on DavMail) and
 * the bytes are never lossily round-tripped through UTF-8. Use this whenever
 * the raw message is going to be re-uploaded (APPEND / cross-account move).
 */
export async function imapFetchRawMessageBase64(
  config: ImapConfig,
  folder: string,
  uid: number
): Promise<string> {
  return invoke<string>('imap_fetch_raw_message_base64', { config, folder, uid });
}

/**
 * Verify a PEC envelope's signature on the original bytes. Rust always
 * resolves to a verdict; only an IPC failure rejects.
 */
export async function pecVerifyMessage(
  config: ImapConfig,
  folder: string,
  uid: number,
  expectedMessageId: string | null,
  expectedSize: number | null
): Promise<PecVerdict> {
  return invoke<PecVerdict>('pec_verify_message', { config, folder, uid, expectedMessageId, expectedSize });
}

/**
 * Check multiple folders for new UIDs in a single IMAP connection.
 * Replaces N separate imapGetFolderStatus + imapFetchNewUids calls with one round-trip.
 */
export async function imapDeltaCheck(
  config: ImapConfig,
  folders: DeltaCheckRequest[]
): Promise<DeltaCheckResult[]> {
  return invoke<DeltaCheckResult[]>('imap_delta_check', { config, folders });
}

/**
 * Sync a folder in a single IMAP connection: SELECT → UID SEARCH → batched UID FETCH.
 * When `sinceDate` is provided (format `DD-Mon-YYYY`), uses `UID SEARCH SINCE <date>`
 * to only fetch messages from that date onward, avoiding timeouts on large folders.
 */
export async function imapSyncFolder(
  config: ImapConfig,
  folder: string,
  batchSize: number,
  sinceDate?: string | null,
): Promise<ImapFolderSyncResult> {
  return invoke<ImapFolderSyncResult>('imap_sync_folder', { config, folder, batchSize, sinceDate: sinceDate ?? null });
}

/**
 * Start an IMAP IDLE watcher for the given folder.
 * The Rust side spawns a dedicated long-lived session and emits
 * `imap-idle-event` Tauri events on activity. Idempotent — calling twice
 * for the same `(accountId, folder)` is a no-op.
 */
export async function imapIdleStart(
  accountId: string,
  folder: string,
  config: ImapConfig,
): Promise<void> {
  return invoke<void>('imap_idle_start', { accountId, folder, config });
}

export async function imapIdleStop(
  accountId: string,
  folder: string,
): Promise<void> {
  return invoke<void>('imap_idle_stop', { accountId, folder });
}

export async function imapIdleStopAccount(accountId: string): Promise<void> {
  return invoke<void>('imap_idle_stop_account', { accountId });
}

export async function imapIdleStopAll(): Promise<void> {
  return invoke<void>('imap_idle_stop_all');
}

export async function imapIdleList(): Promise<string[]> {
  return invoke<string[]>('imap_idle_list');
}

export interface ImapIdleEvent {
  account_id: string;
  folder: string;
  /** "started" | "new" | "timeout" | "error" | "unsupported" | "stopped" */
  kind: string;
}

/**
 * Search a folder for UIDs without fetching message bodies.
 * Returns UIDs and folder status — lightweight alternative to `imapSyncFolder`
 * for callers that fetch messages in smaller IPC-friendly chunks.
 */
export async function imapSearchFolder(
  config: ImapConfig,
  folder: string,
  sinceDate?: string | null,
): Promise<ImapFolderSearchResult> {
  return invoke<ImapFolderSearchResult>('imap_search_folder', { config, folder, sinceDate: sinceDate ?? null });
}

// ---------- Zero-IPC sync types ----------

/**
 * Minimal data returned per message after Rust has persisted the batch to SQLite.
 * Only what JWZ threading needs — ~200 bytes per message, regardless of body size.
 * WebKit never receives or allocates memory for message bodies during sync.
 */
export interface ImapSyncHeader {
  local_id: string;
  /** IMAP UID of this message in its folder. Used for accurate lastUid tracking. */
  uid: number;
  message_id: string | null;
  in_reply_to: string | null;
  references: string | null;
  subject: string | null;
  date: number;
  label_id: string;
  is_read: boolean;
  is_starred: boolean;
  is_draft: boolean;
  has_attachments: boolean;
  snippet: string;
  from_address: string | null;
  from_name: string | null;
  /** true = stored to DB; false = skipped (duplicate RFC ID from another folder). */
  stored: boolean;
}

/**
 * Thread data sent from TypeScript to Rust after JWZ threading completes.
 * Pre-computed aggregate values — Rust writes them directly without SQL aggregates.
 */
export interface ImapThreadUpdate {
  thread_id: string;
  message_ids: string[];
  subject: string | null;
  snippet: string | null;
  last_message_at: number;
  is_read: boolean;
  is_starred: boolean;
  has_attachments: boolean;
  label_ids: string[];
}

/**
 * Fetch a batch of messages from IMAP and write thread, message (with full body),
 * and attachments directly to SQLite via rusqlite — zero WebKit IPC for SQL writes.
 * Returns only the minimal ImapSyncHeader slice needed for JWZ threading.
 */
export async function imapFetchAndStore(
  config: ImapConfig,
  accountId: string,
  folder: string,
  labelId: string,
  uids: number[],
  cutoffDate: number, // Unix seconds; 0 = no cutoff
): Promise<ImapSyncHeader[]> {
  return invoke<ImapSyncHeader[]>('imap_fetch_and_store', {
    config,
    accountId,
    folder,
    labelId,
    uids,
    cutoffDate,
  });
}

/**
 * Finalize threads after JWZ threading in TypeScript.
 * Writes final thread records, thread_labels, and message thread_id updates via rusqlite.
 * Also cleans up orphaned placeholder threads.
 * Returns the number of threads stored.
 */
export async function imapStoreThreads(
  accountId: string,
  threadUpdates: ImapThreadUpdate[],
  allLocalIds: string[],
): Promise<number> {
  return invoke<number>('imap_store_threads', {
    accountId,
    threadUpdates,
    allLocalIds,
  });
}

/** One message's List-Unsubscribe headers, from a header-only fetch. */
export interface ImapListHeaders {
  uid: number;
  list_unsubscribe: string | null;
  list_unsubscribe_post: string | null;
}

/**
 * Fetch ONLY the List-Unsubscribe headers for a UID range.
 *
 * Used by the unsubscribe backfill: the bodies of these messages are already
 * cached locally, so the full-body fetch path must not be reused.
 *
 * @param wholeHeader `false` fetches `HEADER.FIELDS (LIST-UNSUBSCRIBE …)`, a few
 * hundred bytes per message. DavMail returns an EMPTY literal for that (its
 * HEADER.FIELDS support covers a fixed set of EWS properties that excludes
 * List-Unsubscribe), so the caller probes and retries with `true`, which pulls
 * the full header block (~12 KB/message) instead. Rejects with a "server
 * ignored HEADER.FIELDS" error if a literal is big enough to be a mangled body
 * fetch — the caller must stop, not retry.
 */
export async function imapFetchListHeaders(
  config: ImapConfig,
  folder: string,
  uidRange: string,
  wholeHeader = false,
): Promise<ImapListHeaders[]> {
  return invoke<ImapListHeaders[]>('imap_fetch_list_headers', {
    config,
    folder,
    uidRange,
    wholeHeader,
  });
}

/**
 * Raw IMAP diagnostic: bypasses async-imap to show raw server responses.
 */
export async function imapRawFetchDiagnostic(
  config: ImapConfig,
  folder: string,
  uidRange: string,
): Promise<string> {
  return invoke<string>('imap_raw_fetch_diagnostic', { config, folder, uidRange });
}

// ---------- SMTP commands ----------

/**
 * Send a pre-built RFC 2822 email via SMTP.
 * @param rawEmail - The full email message encoded as base64url.
 */
export async function smtpSendEmail(
  config: SmtpConfig,
  rawEmail: string
): Promise<SmtpSendResult> {
  return invoke<SmtpSendResult>('smtp_send_email', { config, rawEmail });
}

/**
 * Test SMTP connectivity by connecting and authenticating.
 */
export async function smtpTestConnection(config: SmtpConfig): Promise<SmtpSendResult> {
  return invoke<SmtpSendResult>('smtp_test_connection', { config });
}
