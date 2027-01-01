use async_imap::{types::Flag, Authenticator, Client, Session};
use base64::Engine;
use futures::StreamExt;
use mail_parser::{MessageParser, MimeHeaders};
use std::collections::HashSet;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_native_tls::TlsStream;

use super::auth_results::AuthTrust;
use super::types::*;

// ---------- Timeout constants ----------

const TCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
const AUTH_TIMEOUT: Duration = Duration::from_secs(30);
const IMAP_CMD_TIMEOUT: Duration = Duration::from_secs(30);
const IMAP_FETCH_TIMEOUT: Duration = Duration::from_secs(120);

/// How long to wait for the FIRST line of a `BODY.PEEK[]` response when pulling
/// ONE whole message (attachment download / inline-CID resolution).
///
/// DavMail (Exchange/EWS → IMAP) stages the entire message from EWS *before*
/// emitting the `* n FETCH (… {size}` header line, so on a large mail (tens of
/// MB) nothing at all arrives for minutes. The generic 60s per-line budget used
/// by bulk sync turned that into a `FETCH timeout`, and every retry restarted
/// the whole EWS staging — a 28 MB email could never be downloaded.
const IMAP_SINGLE_MESSAGE_FETCH_TIMEOUT: Duration = Duration::from_secs(600);

/// Per-line budget for bulk (multi-message) FETCH responses during sync.
const IMAP_BULK_FETCH_LINE_TIMEOUT: Duration = Duration::from_secs(60);

/// Budget for a raw-TCP command that only exchanges control lines (LOGIN,
/// SELECT). Deliberately above [`IMAP_CMD_TIMEOUT`]: DavMail serializes work per
/// account, so a SELECT issued while another connection is staging a large
/// message from EWS can legitimately sit for well over 30s.
const IMAP_RAW_CMD_TIMEOUT: Duration = Duration::from_secs(90);
const IMAP_SEARCH_TIMEOUT: Duration = Duration::from_secs(60);
const OVERALL_CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard wall-clock budget for a single raw-TCP fetch of a UID batch. DavMail can
/// hang mid-fetch on messages it cannot serve, in ways the per-read timeouts do
/// not catch (e.g. before the literal is even reached). This total cap guarantees
/// a batch can never freeze the sync: on expiry we return a "literal stalled"
/// error, which the TS layer treats as unfetchable and isolates via recursion.
/// Sized for a slow-but-healthy DavMail (~9s/message observed on attachment-heavy
/// folders): killing a healthy batch is expensive — both halves get re-downloaded
/// from scratch — so the cap must comfortably exceed honest worst-case throughput.
const RAW_FETCH_TOTAL_TIMEOUT: Duration = Duration::from_secs(180);

/// Configure TCP keepalive and nodelay on a connected socket.
fn configure_tcp_socket(stream: &TcpStream) {
    // Set TCP nodelay via tokio's built-in API
    if let Err(e) = stream.set_nodelay(true) {
        log::warn!("Failed to set TCP_NODELAY: {e}");
    }

    // Set TCP keepalive via socket2
    let sock_ref = socket2::SockRef::from(stream);
    let keepalive = socket2::TcpKeepalive::new()
        .with_time(Duration::from_secs(60))
        .with_interval(Duration::from_secs(60));
    if let Err(e) = sock_ref.set_tcp_keepalive(&keepalive) {
        log::warn!("Failed to set TCP keepalive: {e}");
    }
}

// ---------- XOAUTH2 authenticator ----------

struct XOAuth2 {
    response: Vec<u8>,
}

impl XOAuth2 {
    fn new(user: &str, access_token: &str) -> Self {
        // XOAUTH2 format: "user=" {user} "\x01auth=Bearer " {token} "\x01\x01"
        let s = format!("user={}\x01auth=Bearer {}\x01\x01", user, access_token);
        Self {
            response: s.into_bytes(),
        }
    }
}

impl Authenticator for XOAuth2 {
    type Response = Vec<u8>;
    fn process(&mut self, _challenge: &[u8]) -> Self::Response {
        // Return the initial XOAUTH2 string on the first (empty) challenge.
        // If the server sends a second challenge it means auth failed; we send
        // an empty response to let the server return a proper error.
        std::mem::take(&mut self.response)
    }
}

// ---------- Stream wrapper ----------

/// Wrapper to unify TLS / plain streams so Session can be generic.
pub(crate) enum ImapStream {
    Tls(TlsStream<TcpStream>),
    Plain(TcpStream),
}

impl tokio::io::AsyncRead for ImapStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            ImapStream::Tls(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            ImapStream::Plain(s) => std::pin::Pin::new(s).poll_read(cx, buf),
        }
    }
}

impl tokio::io::AsyncWrite for ImapStream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            ImapStream::Tls(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            ImapStream::Plain(s) => std::pin::Pin::new(s).poll_write(cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            ImapStream::Tls(s) => std::pin::Pin::new(s).poll_flush(cx),
            ImapStream::Plain(s) => std::pin::Pin::new(s).poll_flush(cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            ImapStream::Tls(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            ImapStream::Plain(s) => std::pin::Pin::new(s).poll_shutdown(cx),
        }
    }
}

impl std::fmt::Debug for ImapStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ImapStream::Tls(_) => write!(f, "ImapStream::Tls"),
            ImapStream::Plain(_) => write!(f, "ImapStream::Plain"),
        }
    }
}

// ---------- TLS helper ----------

/// Build a TLS connector, optionally accepting invalid certificates
/// (for local mail bridges like ProtonMail Bridge with self-signed certs).
fn build_tls_connector(accept_invalid_certs: bool) -> Result<native_tls::TlsConnector, String> {
    let mut builder = native_tls::TlsConnector::builder();
    if accept_invalid_certs {
        builder.danger_accept_invalid_certs(true);
        builder.danger_accept_invalid_hostnames(true);
    }
    builder.build().map_err(|e| format!("Failed to create TLS connector: {e}"))
}

// ---------- Public API ----------

type ImapSession = Session<ImapStream>;

/// Establish an IMAP connection and authenticate.
///
/// Supports TLS (direct), STARTTLS (upgrade), and plain connections.
/// Auth methods: "password" (LOGIN) or "oauth2" (XOAUTH2).
///
/// Wraps the entire connection + auth sequence in a 60s overall timeout.
pub async fn connect(config: &ImapConfig) -> Result<ImapSession, String> {
    tokio::time::timeout(OVERALL_CONNECT_TIMEOUT, connect_inner(config))
        .await
        .map_err(|_| format!(
            "IMAP connection to {}:{} timed out after {}s — check your server settings or network connection",
            config.host, config.port, OVERALL_CONNECT_TIMEOUT.as_secs()
        ))?
}

async fn connect_inner(config: &ImapConfig) -> Result<ImapSession, String> {
    if config.security == "starttls" {
        return connect_starttls(config).await;
    }

    let stream = connect_stream(config).await?;
    let client = Client::new(stream);

    tokio::time::timeout(AUTH_TIMEOUT, authenticate(client, config))
        .await
        .map_err(|_| format!(
            "IMAP authentication timed out after {}s — check your server settings or network connection",
            AUTH_TIMEOUT.as_secs()
        ))?
}

/// List all IMAP folders/mailboxes.
pub async fn list_folders(session: &mut ImapSession) -> Result<Vec<ImapFolder>, String> {
    let names_stream = tokio::time::timeout(IMAP_CMD_TIMEOUT, session.list(Some(""), Some("*")))
        .await
        .map_err(|_| format!("LIST timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("LIST failed: {e}"))?;

    let names: Vec<_> = tokio::time::timeout(IMAP_CMD_TIMEOUT, names_stream.collect::<Vec<_>>())
        .await
        .map_err(|_| format!("LIST stream timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .into_iter()
        .filter_map(|r| r.ok())
        .collect();

    let mut folders = Vec::new();
    for name in &names {
        let raw_path = name.name().to_string();
        let delimiter = name.delimiter().unwrap_or("/").to_string();

        // Decode modified UTF-7 (RFC 3501 §5.1.3) to UTF-8 for display
        let path = utf7_imap::decode_utf7_imap(raw_path.clone());

        // Extract display name (last segment after delimiter)
        let display_name = path
            .rsplit_once(&delimiter)
            .map(|(_, last)| last.to_string())
            .unwrap_or_else(|| path.clone());

        // Detect special-use from attributes (RFC 6154)
        let special_use = detect_special_use(name);

        // Derive parent path from the decoded path and delimiter
        let parent_path = path.rsplit_once(&delimiter).map(|(parent, _)| parent.to_string());

        // Get message counts via STATUS — use raw_path for IMAP commands
        let (exists, unseen) = match tokio::time::timeout(
            IMAP_CMD_TIMEOUT,
            session.status(&raw_path, "(MESSAGES UNSEEN)"),
        ).await {
            Ok(Ok(mailbox)) => (mailbox.exists, mailbox.unseen.unwrap_or(0)),
            _ => (0, 0),
        };

        folders.push(ImapFolder {
            path,
            raw_path,
            name: display_name,
            delimiter,
            special_use,
            exists,
            unseen,
            parent_path,
            has_children: false, // computed in the second pass below
        });
    }

    // Second pass: mark folders that have at least one direct child.
    // A folder F has children if any other folder's path starts with "F.path + delimiter".
    let paths: Vec<(String, String)> = folders
        .iter()
        .map(|f| (f.path.clone(), f.delimiter.clone()))
        .collect();
    for folder in &mut folders {
        let prefix = format!("{}{}", folder.path, folder.delimiter);
        folder.has_children = paths.iter().any(|(p, _)| p.starts_with(&prefix) && p.len() > prefix.len());
    }

    Ok(folders)
}

/// Create a new IMAP mailbox. `folder_path` must be in UTF-8; it is encoded
/// to modified UTF-7 before being sent to the server.
pub async fn create_folder(session: &mut ImapSession, folder_path: &str) -> Result<(), String> {
    let raw = utf7_imap::encode_utf7_imap(folder_path.to_string());
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.create(&raw))
        .await
        .map_err(|_| format!("CREATE \"{folder_path}\" timed out"))?
        .map_err(|e| format!("CREATE \"{folder_path}\" failed: {e}"))
}

/// Rename an existing IMAP mailbox.
pub async fn rename_folder(
    session: &mut ImapSession,
    old_path: &str,
    new_path: &str,
) -> Result<(), String> {
    let raw_old = utf7_imap::encode_utf7_imap(old_path.to_string());
    let raw_new = utf7_imap::encode_utf7_imap(new_path.to_string());
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.rename(&raw_old, &raw_new))
        .await
        .map_err(|_| format!("RENAME \"{old_path}\" → \"{new_path}\" timed out"))?
        .map_err(|e| format!("RENAME \"{old_path}\" → \"{new_path}\" failed: {e}"))
}

/// Delete an IMAP mailbox.
pub async fn delete_folder(session: &mut ImapSession, folder_path: &str) -> Result<(), String> {
    let raw = utf7_imap::encode_utf7_imap(folder_path.to_string());
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.delete(&raw))
        .await
        .map_err(|_| format!("DELETE \"{folder_path}\" timed out"))?
        .map_err(|e| format!("DELETE \"{folder_path}\" failed: {e}"))
}

/// Build an `ImapFolderStatus` from a SELECT/STATUS response, warning when the
/// server omits the RFC 3501-mandatory UIDVALIDITY/UIDNEXT. The 0 fallback is
/// kept (so a quirky server stays non-fatal) but logged, since a 0 UIDVALIDITY
/// can invalidate the cached UID state and a 0 UIDNEXT breaks delta tracking.
fn folder_status_from_mailbox(
    folder: &str,
    uid_validity: Option<u32>,
    uid_next: Option<u32>,
    exists: u32,
    unseen: Option<u32>,
    highest_modseq: Option<u64>,
) -> ImapFolderStatus {
    if uid_validity.is_none() {
        log::warn!("IMAP {folder}: server omitted UIDVALIDITY — defaulting to 0 (UID cache may be invalidated)");
    }
    if uid_next.is_none() {
        log::warn!("IMAP {folder}: server omitted UIDNEXT — defaulting to 0 (delta sync may be impaired)");
    }
    ImapFolderStatus {
        uidvalidity: uid_validity.unwrap_or(0),
        uidnext: uid_next.unwrap_or(0),
        exists,
        unseen: unseen.unwrap_or(0),
        highest_modseq,
    }
}

/// Fetch messages from a folder by UID range (e.g. "1:100" or "500:*").
pub async fn fetch_messages(
    session: &mut ImapSession,
    folder: &str,
    uid_range: &str,
    trust: &AuthTrust,
) -> Result<ImapFetchResult, String> {
    let mailbox = tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let folder_status = folder_status_from_mailbox(
        folder,
        mailbox.uid_validity,
        mailbox.uid_next,
        mailbox.exists,
        mailbox.unseen,
        mailbox.highest_modseq,
    );

    log::info!(
        "IMAP SELECT {folder}: exists={}, uidvalidity={}, uidnext={}, fetching UIDs: {uid_range}",
        mailbox.exists,
        mailbox.uid_validity.unwrap_or(0),
        mailbox.uid_next.unwrap_or(0),
    );

    // Try UID FETCH first; if the stream is empty, fall back to sequence-number FETCH.
    // Some IMAP servers return empty streams for UID FETCH despite valid UIDs.
    let fetches = tokio::time::timeout(IMAP_FETCH_TIMEOUT, async {
        let stream = session
            .uid_fetch(uid_range, "UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[]")
            .await
            .map_err(|e| format!("UID FETCH {folder} uids={uid_range} failed: {e}"))?;
        Ok::<_, String>(stream.collect::<Vec<_>>().await)
    })
    .await
    .map_err(|_| format!("UID FETCH {folder} timed out after {}s — check your server settings or network connection", IMAP_FETCH_TIMEOUT.as_secs()))?;

    let raw_fetches: Vec<_> = fetches?;
    let mut fetch_ok = 0u32;
    let mut fetch_err = 0u32;
    let mut fetches = Vec::new();
    for r in raw_fetches {
        match r {
            Ok(f) => { fetch_ok += 1; fetches.push(f); }
            Err(e) => { fetch_err += 1; log::warn!("IMAP fetch stream error in {folder}: {e}"); }
        }
    }
    log::info!("IMAP FETCH {folder}: {fetch_ok} ok, {fetch_err} errors from uid_fetch");

    // If async-imap returned nothing but messages exist, fallback to raw TCP fetch
    if fetches.is_empty() && mailbox.exists > 0 {
        log::warn!("IMAP {folder}: async-imap returned 0 items but exists={}. Falling back to raw TCP fetch...", mailbox.exists);
        // Return early with raw fetch result — caller doesn't need to know about the fallback
        return Err(format!("ASYNC_IMAP_EMPTY:{folder}"));
    }

    let parser = MessageParser::default();
    let mut messages = Vec::new();
    for fetch in &fetches {
        let uid = match fetch.uid {
            Some(u) => u,
            None => { log::warn!("IMAP FETCH {folder}: response missing UID"); continue; }
        };

        let raw = match fetch.body() {
            Some(b) => b,
            None => { log::warn!("IMAP FETCH {folder}: UID {uid} has no body"); continue; }
        };

        let raw_size = fetch.size.unwrap_or(raw.len() as u32);
        let flags: Vec<_> = fetch.flags().collect();

        // Skip messages marked \Deleted but not yet expunged (ghost drafts / tombstones)
        if flags.iter().any(|f| matches!(f, Flag::Deleted)) {
            log::debug!("IMAP FETCH {folder}: skipping UID {uid} — has \\Deleted flag");
            continue;
        }

        let is_read = flags.iter().any(|f| matches!(f, Flag::Seen));
        let is_starred = flags.iter().any(|f| matches!(f, Flag::Flagged));
        let is_draft = flags.iter().any(|f| matches!(f, Flag::Draft));

        // Extract INTERNALDATE as fallback for messages with unparseable Date headers
        let internal_date = fetch.internal_date().map(|dt| dt.timestamp());

        match parse_message(&parser, raw, uid, folder, raw_size, is_read, is_starred, is_draft, internal_date, trust) {
            Ok(msg) => messages.push(msg),
            Err(e) => {
                log::warn!("Failed to parse message UID {uid}: {e}");
            }
        }
    }

    // If async-imap received fetch responses but none had a parseable body,
    // DavMail and some Exchange proxies return BODY[] in a non-standard format
    // that async-imap can't extract. Fall back to raw TCP which handles it correctly.
    if messages.is_empty() && !fetches.is_empty() {
        log::warn!(
            "IMAP {folder}: {} fetches received but 0 messages had parseable bodies. Falling back to raw TCP fetch...",
            fetches.len()
        );
        return Err(format!("ASYNC_IMAP_EMPTY:{folder}"));
    }

    Ok(ImapFetchResult {
        messages,
        folder_status,
    })
}

/// Fetch a single message body by UID.
pub async fn fetch_message_body(
    session: &mut ImapSession,
    folder: &str,
    uid: u32,
    trust: &AuthTrust,
) -> Result<ImapMessage, String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let uid_str = uid.to_string();
    let fetches: Vec<_> = tokio::time::timeout(IMAP_FETCH_TIMEOUT, async {
        let stream = session
            .uid_fetch(&uid_str, "UID FLAGS BODY.PEEK[]")
            .await
            .map_err(|e| format!("UID FETCH failed: {e}"))?;
        Ok::<_, String>(stream.collect::<Vec<_>>().await)
    })
    .await
    .map_err(|_| format!("UID FETCH for UID {uid} timed out after {}s — check your server settings or network connection", IMAP_FETCH_TIMEOUT.as_secs()))?
    ?
    .into_iter()
    .filter_map(|r| r.ok())
    .collect();

    let fetch = fetches
        .first()
        .ok_or_else(|| format!("Message UID {uid} not found in {folder}"))?;

    let raw = fetch
        .body()
        .ok_or_else(|| format!("No body for UID {uid}"))?;

    let raw_size = raw.len() as u32;
    let flags: Vec<_> = fetch.flags().collect();

    if flags.iter().any(|f| matches!(f, Flag::Deleted)) {
        return Err(format!("Message UID {uid} in {folder} has \\Deleted flag — skipped"));
    }

    let is_read = flags.iter().any(|f| matches!(f, Flag::Seen));
    let is_starred = flags.iter().any(|f| matches!(f, Flag::Flagged));
    let is_draft = flags.iter().any(|f| matches!(f, Flag::Draft));

    let parser = MessageParser::default();
    parse_message(&parser, raw, uid, folder, raw_size, is_read, is_starred, is_draft, None, trust)
}

/// Get UIDs of messages newer than `last_uid`.
pub async fn fetch_new_uids(
    session: &mut ImapSession,
    folder: &str,
    last_uid: u32,
) -> Result<Vec<u32>, String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let query = format!("{}:* NOT DELETED", last_uid + 1);
    let uids = tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&query))
        .await
        .map_err(|_| format!("UID SEARCH timed out after {}s — check your server settings or network connection", IMAP_SEARCH_TIMEOUT.as_secs()))?
        .map_err(|e| format!("UID SEARCH failed: {e}"))?;

    // Filter out last_uid itself (IMAP returns it if it's the highest UID)
    let mut result: Vec<u32> = uids.into_iter().filter(|&u| u > last_uid).collect();
    result.sort();
    Ok(result)
}

/// Search a folder for messages carrying the given RFC Message-ID.
///
/// Used by the send-retry guard: when a send fails ambiguously (e.g. the SMTP
/// transaction times out after DATA was accepted) the queued retry must not
/// deliver a second copy. `HEADER MESSAGE-ID` matches on a substring of the
/// header value, so the bare id matches the `<id>` the server stored.
pub async fn search_message_id(
    session: &mut ImapSession,
    folder: &str,
    message_id: &str,
) -> Result<Vec<u32>, String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let escaped = message_id.replace('\\', "\\\\").replace('"', "\\\"");
    let query = format!("HEADER MESSAGE-ID \"{escaped}\"");
    let uids = tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&query))
        .await
        .map_err(|_| format!("UID SEARCH HEADER MESSAGE-ID timed out after {}s", IMAP_SEARCH_TIMEOUT.as_secs()))?
        .map_err(|e| format!("UID SEARCH HEADER MESSAGE-ID failed: {e}"))?;

    let mut result: Vec<u32> = uids.into_iter().collect();
    result.sort();
    Ok(result)
}

/// Search for all UIDs in a folder using `UID SEARCH ALL`.
/// Returns real UIDs sorted ascending — avoids the sparse UID gap problem.
pub async fn search_all_uids(
    session: &mut ImapSession,
    folder: &str,
) -> Result<Vec<u32>, String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let uids = tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search("NOT DELETED"))
        .await
        .map_err(|_| format!("UID SEARCH NOT DELETED timed out after {}s — check your server settings or network connection", IMAP_SEARCH_TIMEOUT.as_secs()))?
        .map_err(|e| format!("UID SEARCH NOT DELETED failed: {e}"))?;

    let mut result: Vec<u32> = uids.into_iter().collect();
    result.sort();
    Ok(result)
}

/// Given a list of locally-unread UIDs, returns which ones the server currently
/// considers SEEN (i.e. `\Seen` flag is set).  Uses `UID SEARCH UID <set> SEEN`
/// so only the UIDs we care about are examined — no full-folder scan.
pub async fn check_seen_uids(
    session: &mut ImapSession,
    folder: &str,
    uids: &[u32],
) -> Result<Vec<u32>, String> {
    if uids.is_empty() {
        return Ok(vec![]);
    }

    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out"))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    // Build a UID set string, e.g. "1,5,10,42"
    let uid_set = uids.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
    let query = format!("UID {uid_set} SEEN");

    let result = tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&query))
        .await
        .map_err(|_| format!("UID SEARCH SEEN timed out for {folder}"))?
        .map_err(|e| format!("UID SEARCH SEEN failed for {folder}: {e}"))?;

    let mut seen: Vec<u32> = result.into_iter().collect();
    seen.sort();
    Ok(seen)
}

/// Set or remove flags on messages.
///
/// `flag_op`: "+FLAGS" to add, "-FLAGS" to remove
/// `flags`: e.g. "(\\Seen)" or "(\\Flagged)"
pub async fn set_flags(
    session: &mut ImapSession,
    folder: &str,
    uid_set: &str,
    flag_op: &str,
    flags: &str,
) -> Result<(), String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let query = format!("{flag_op} {flags}");
    tokio::time::timeout(IMAP_CMD_TIMEOUT, async {
        let stream = session
            .uid_store(uid_set, &query)
            .await
            .map_err(|e| format!("UID STORE failed: {e}"))?;
        let _: Vec<_> = stream.collect().await;
        Ok::<_, String>(())
    })
    .await
    .map_err(|_| format!("UID STORE timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
}

/// Move messages between folders.
///
/// Tries MOVE first; falls back to COPY + flag Deleted + EXPUNGE.
pub async fn move_messages(
    session: &mut ImapSession,
    source_folder: &str,
    uid_set: &str,
    dest_folder: &str,
) -> Result<(), String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(source_folder))
        .await
        .map_err(|_| format!("SELECT {source_folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {source_folder} failed: {e}"))?;

    // Try MOVE extension first
    match tokio::time::timeout(IMAP_CMD_TIMEOUT, session.uid_mv(uid_set, dest_folder)).await {
        Ok(Ok(())) => return Ok(()),
        _ => {
            // Fallback: COPY, then mark Deleted, then EXPUNGE
            tokio::time::timeout(IMAP_CMD_TIMEOUT, session.uid_copy(uid_set, dest_folder))
                .await
                .map_err(|_| format!("UID COPY timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
                .map_err(|e| format!("UID COPY failed: {e}"))?;

            tokio::time::timeout(IMAP_CMD_TIMEOUT, async {
                let store_stream = session
                    .uid_store(uid_set, "+FLAGS (\\Deleted)")
                    .await
                    .map_err(|e| format!("UID STORE +Deleted failed: {e}"))?;
                let _: Vec<_> = store_stream.collect().await;
                Ok::<_, String>(())
            })
            .await
            .map_err(|_| format!("UID STORE +Deleted timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))??;

            tokio::time::timeout(IMAP_CMD_TIMEOUT, async {
                let expunge_stream = session
                    .expunge()
                    .await
                    .map_err(|e| format!("EXPUNGE failed: {e}"))?;
                let results: Vec<_> = expunge_stream.collect().await;
                for r in results {
                    r.map_err(|e| format!("EXPUNGE stream error: {e}"))?;
                }
                Ok::<_, String>(())
            })
            .await
            .map_err(|_| format!("EXPUNGE timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))??;
        }
    }

    Ok(())
}

/// Flag messages as deleted and expunge them.
///
/// Uses UID EXPUNGE (RFC 4315) when the server supports UIDPLUS, to expunge only
/// the targeted UIDs rather than all \Deleted messages in the folder. Falls back
/// to a plain EXPUNGE if UID EXPUNGE fails.
pub async fn delete_messages(
    session: &mut ImapSession,
    folder: &str,
    uid_set: &str,
) -> Result<(), String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    tokio::time::timeout(IMAP_CMD_TIMEOUT, async {
        let store_stream = session
            .uid_store(uid_set, "+FLAGS (\\Deleted)")
            .await
            .map_err(|e| format!("UID STORE +Deleted failed: {e}"))?;
        let _: Vec<_> = store_stream.collect().await;
        Ok::<_, String>(())
    })
    .await
    .map_err(|_| format!("UID STORE +Deleted timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))??;

    // Prefer UID EXPUNGE (RFC 4315 UIDPLUS) to expunge only the targeted messages.
    // Fall back to plain EXPUNGE if the server does not support it.
    let uid_expunge_result = tokio::time::timeout(IMAP_CMD_TIMEOUT, async {
        let expunge_stream = session
            .uid_expunge(uid_set)
            .await
            .map_err(|e| format!("UID EXPUNGE failed: {e}"))?;
        let results: Vec<_> = expunge_stream.collect().await;
        for r in results {
            r.map_err(|e| format!("UID EXPUNGE stream error: {e}"))?;
        }
        Ok::<_, String>(())
    })
    .await
    .map_err(|_| format!("UID EXPUNGE timed out after {}s", IMAP_CMD_TIMEOUT.as_secs()))
    .and_then(|r| r);

    if uid_expunge_result.is_err() {
        // Fallback: plain EXPUNGE (expunges all \Deleted in the folder)
        tokio::time::timeout(IMAP_CMD_TIMEOUT, async {
            let expunge_stream = session
                .expunge()
                .await
                .map_err(|e| format!("EXPUNGE failed: {e}"))?;
            let results: Vec<_> = expunge_stream.collect().await;
            for r in results {
                r.map_err(|e| format!("EXPUNGE stream error: {e}"))?;
            }
            Ok::<_, String>(())
        })
        .await
        .map_err(|_| format!("EXPUNGE timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))??;
    }

    Ok(())
}

/// Append a raw message to a folder (for saving sent mail or drafts).
/// Returns the UID assigned to the new message.
///
/// Reads UIDNEXT before APPEND, then verifies with a post-APPEND STATUS check.
/// If another message was appended concurrently (UIDNEXT jumped by more than 1),
/// falls back to searching the new UID range to find the appended message.
///
/// `internal_date` is an IMAP date-time (`"01-Feb-2024 09:15:00 +0100"`, unquoted).
/// It is what the server stores as the message's INTERNALDATE — without it the
/// server stamps the APPEND time, so a moved message would show up on the server
/// (and in every other client) dated the day it was moved instead of the day it
/// was received.
pub async fn append_message(
    session: &mut ImapSession,
    folder: &str,
    flags: Option<&str>,
    internal_date: Option<&str>,
    raw_message: &[u8],
) -> Result<u32, String> {
    // The date goes into the APPEND command line verbatim, so it must be quoted
    // and must not be able to break out of the literal.
    let quoted_date = match internal_date {
        Some(d) if !d.is_empty() => {
            if d.contains('"') || d.contains('\r') || d.contains('\n') {
                return Err(format!("invalid INTERNALDATE: {d}"));
            }
            Some(format!("\"{d}\""))
        }
        _ => None,
    };
    // Read UIDNEXT before APPEND.
    let status_before = tokio::time::timeout(
        IMAP_CMD_TIMEOUT,
        session.status(folder, "(UIDNEXT)"),
    )
    .await
    .map_err(|_| format!("STATUS timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
    .map_err(|e| format!("STATUS failed: {e}"))?;
    let uid_next_before = status_before.uid_next.unwrap_or(0);

    tokio::time::timeout(
        IMAP_FETCH_TIMEOUT,
        session.append(folder, flags, quoted_date.as_deref(), raw_message),
    )
        .await
        .map_err(|_| format!("APPEND timed out after {}s — check your server settings or network connection", IMAP_FETCH_TIMEOUT.as_secs()))?
        .map_err(|e| format!("APPEND failed: {e}"))?;

    // Verify with a post-APPEND STATUS to detect concurrent appends.
    let status_after = tokio::time::timeout(
        IMAP_CMD_TIMEOUT,
        session.status(folder, "(UIDNEXT)"),
    )
    .await
    .map_err(|_| format!("STATUS (post-append) timed out after {}s", IMAP_CMD_TIMEOUT.as_secs()))?
    .map_err(|e| format!("STATUS (post-append) failed: {e}"))?;
    let uid_next_after = status_after.uid_next.unwrap_or(0);

    let resolved_uid = if uid_next_before == 0 || uid_next_after == 0 {
        // Server didn't report UIDNEXT; return best-effort value.
        uid_next_before
    } else if uid_next_after == uid_next_before + 1 {
        // Happy path: exactly one message was appended, UID = uid_next_before.
        uid_next_before
    } else if uid_next_after > uid_next_before + 1 {
        // Concurrent appends occurred. Search the new UID range to find messages
        // appended since uid_next_before and return the highest one (ours is last).
        let search_query = format!("{}:{} NOT DELETED", uid_next_before, uid_next_after - 1);
        let mailbox = tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
            .await
            .map_err(|_| format!("SELECT {folder} timed out after {}s", IMAP_CMD_TIMEOUT.as_secs()))?
            .map_err(|e| format!("SELECT {folder} failed: {e}"))?;
        let _ = mailbox; // only needed to enter the folder
        match tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&search_query)).await {
            Ok(Ok(uids)) => {
                if let Some(&highest) = uids.iter().max() {
                    log::warn!(
                        "append_message: concurrent append detected in {folder} \
                         (uid_next {} → {}), returning highest new UID {}",
                        uid_next_before, uid_next_after, highest
                    );
                    highest
                } else {
                    uid_next_before
                }
            }
            _ => {
                log::warn!(
                    "append_message: post-append UID search failed for {folder}, \
                     falling back to uid_next_before={uid_next_before}"
                );
                uid_next_before
            }
        }
    } else {
        uid_next_before
    };

    // The \Seen flag passed to APPEND above is only a request — plenty of IMAP
    // servers silently drop flags on APPEND (observed on the Termomeccanica
    // account: a just-sent message came back unseen on the next delta sync,
    // which overwrote the optimistic local is_read=true and flipped the thread
    // back to unread). Explicitly STORE it afterwards so it's a real, separate
    // command almost every server honors.
    if resolved_uid > 0 {
        let wants_seen = flags.is_some_and(|f| f.contains("\\Seen"));
        if wants_seen {
            if let Err(e) = set_flags(session, folder, &resolved_uid.to_string(), "+FLAGS", "(\\Seen)").await {
                log::warn!("append_message: failed to explicitly mark UID {resolved_uid} in {folder} as \\Seen: {e}");
            }
        }
    }

    Ok(resolved_uid)
}

/// Get folder status (UIDVALIDITY, UIDNEXT, MESSAGES, UNSEEN).
pub async fn get_folder_status(
    session: &mut ImapSession,
    folder: &str,
) -> Result<ImapFolderStatus, String> {
    let mailbox = tokio::time::timeout(
        IMAP_CMD_TIMEOUT,
        session.status(folder, "(UIDVALIDITY UIDNEXT MESSAGES UNSEEN)"),
    )
    .await
    .map_err(|_| format!("STATUS timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
    .map_err(|e| format!("STATUS failed: {e}"))?;

    Ok(folder_status_from_mailbox(
        folder,
        mailbox.uid_validity,
        mailbox.uid_next,
        mailbox.exists,
        mailbox.unseen,
        mailbox.highest_modseq,
    ))
}

/// Fetch a specific MIME part (attachment) by UID and part ID.
/// Returns the content as standard base64, ready for a `data:` URI.
///
/// Uses `BODY.PEEK[section]` to download only the requested part — avoids
/// pulling the entire message for a single attachment.
pub async fn fetch_attachment(
    session: &mut ImapSession,
    folder: &str,
    uid: u32,
    part_id: &str,
) -> Result<String, String> {
    use async_imap::imap_proto::types::SectionPath;

    // Parse "2" or "1.2" into Vec<u32> for the IMAP section path.
    let part_nums: Vec<u32> = part_id
        .split('.')
        .map(|s| s.parse::<u32>().map_err(|_| format!("Invalid part ID segment in: {part_id}")))
        .collect::<Result<Vec<_>, _>>()?;
    let section_path = SectionPath::Part(part_nums, None);

    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let uid_str = uid.to_string();
    // Fetch only the requested MIME part — avoids downloading the entire message.
    let fetch_cmd = format!("BODY.PEEK[{part_id}]");
    let fetches: Vec<_> = tokio::time::timeout(IMAP_FETCH_TIMEOUT, async {
        let stream = session
            .uid_fetch(&uid_str, fetch_cmd.as_str())
            .await
            .map_err(|e| format!("UID FETCH attachment section failed: {e}"))?;
        Ok::<_, String>(stream.collect::<Vec<_>>().await)
    })
    .await
    .map_err(|_| format!("UID FETCH attachment section timed out after {}s — check your server settings or network connection", IMAP_FETCH_TIMEOUT.as_secs()))?
    ?
    .into_iter()
    .filter_map(|r| r.ok())
    .collect();

    let fetch = fetches
        .first()
        .ok_or_else(|| format!("No response for UID {uid}"))?;

    // BODY[section] returns the raw part body with Content-Transfer-Encoding intact.
    // For base64-encoded attachments (images, binaries), this is base64 text with
    // MIME line breaks (76-char lines per RFC 2045). Strip whitespace to get clean base64.
    // For non-UTF-8 binary (rare, CTE=binary or 8bit), re-encode to base64.
    let section_bytes = fetch
        .section(&section_path)
        .ok_or_else(|| format!("Section {part_id} not found in FETCH response for UID {uid}"))?;

    let base64_str = std::str::from_utf8(section_bytes)
        .map(|s| s.split_whitespace().collect::<String>())
        .unwrap_or_else(|_| base64::engine::general_purpose::STANDARD.encode(section_bytes));

    Ok(base64_str)
}

// ---------- Single-flight whole-message fetch ----------

/// One in-flight `UID FETCH … BODY.PEEK[]` of a whole message, shared by every
/// caller that wants some slice of it.
///
/// Attachment download and inline-CID resolution both pull the ENTIRE message
/// and slice locally (per-part fetches are mangled by DavMail into a near-full
/// message transfer). Opening the reading pane while downloading the attachments
/// therefore pulled the same mail twice on two connections — on a 28 MB email
/// that saturated the link, and DavMail, which serializes work per account,
/// started timing out unrelated SELECTs and logins until the app flipped itself
/// to offline mode.
struct RawMessageFetch {
    /// Delivers the finished body — or the error — to every waiter.
    done: tokio::sync::broadcast::Sender<Result<std::sync::Arc<Vec<u8>>, String>>,
    /// Live `(downloaded, total)` of the leader's transfer, so a follower drives
    /// its own progress bar off the one real download instead of sitting at 0%.
    progress: tokio::sync::watch::Sender<(u64, u64)>,
}

type InflightRawMessages =
    std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<RawMessageFetch>>>;

fn inflight_raw_messages() -> &'static InflightRawMessages {
    static MAP: std::sync::OnceLock<InflightRawMessages> = std::sync::OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Removes the in-flight entry when the leader finishes — or is cancelled.
///
/// Cancellation matters: a Tauri command whose future is dropped mid-fetch would
/// otherwise leave the key behind forever and every later caller would wait on a
/// leader that no longer exists. Dropping the entry also drops the senders, which
/// is exactly how followers learn the leader is gone.
struct InflightGuard {
    key: String,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        let mut map = inflight_raw_messages()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.remove(&self.key);
    }
}

/// Error a follower gets when the leader's future was dropped before it settled.
const SHARED_FETCH_CANCELLED: &str = "shared message fetch was cancelled";

/// Fetch the whole raw message for one UID, joining an identical fetch already
/// in flight instead of opening a second connection for it.
///
/// If the leader is cancelled mid-flight (its Tauri command was dropped), the
/// follower does the fetch itself rather than inheriting a failure it never
/// caused — one retry only, so a cancellation storm cannot recurse.
async fn fetch_whole_message_shared(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    on_progress: &mut Option<&mut (dyn FnMut(u64, u64) + Send)>,
) -> Result<std::sync::Arc<Vec<u8>>, String> {
    match fetch_whole_message_shared_once(config, folder, uid, on_progress).await {
        Err(e) if e == SHARED_FETCH_CANCELLED => {
            log::info!("[raw-msg] leader cancelled folder={folder} uid={uid} — fetching directly");
            fetch_whole_message_shared_once(config, folder, uid, on_progress).await
        }
        other => other,
    }
}

async fn fetch_whole_message_shared_once(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    on_progress: &mut Option<&mut (dyn FnMut(u64, u64) + Send)>,
) -> Result<std::sync::Arc<Vec<u8>>, String> {
    let key = format!(
        "{}:{}\u{1}{}\u{1}{}\u{1}{}",
        config.host, config.port, config.username, folder, uid
    );

    // Subscribe UNDER the lock: a follower that only took the Arc here and
    // subscribed after releasing it could miss the leader's single broadcast and
    // then wait forever.
    let joined = {
        let mut map = inflight_raw_messages()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match map.get(&key) {
            Some(existing) => Err((existing.done.subscribe(), existing.progress.subscribe())),
            None => {
                let (done, _) = tokio::sync::broadcast::channel(1);
                let (progress, _) = tokio::sync::watch::channel((0u64, 0u64));
                let entry = std::sync::Arc::new(RawMessageFetch { done, progress });
                map.insert(key.clone(), std::sync::Arc::clone(&entry));
                Ok(entry)
            }
        }
    };

    let entry = match joined {
        Err((done, progress)) => {
            log::info!("[raw-msg] joining in-flight fetch folder={folder} uid={uid}");
            return follow_whole_message_fetch(done, progress, on_progress).await;
        }
        Ok(entry) => entry,
    };
    let guard = InflightGuard { key };

    // Leader: run the real transfer, mirroring byte progress to the followers.
    let result = {
        let progress_tx = entry.progress.clone();
        let mut relay = move |downloaded: u64, total: u64| {
            let _ = progress_tx.send((downloaded, total));
            if let Some(cb) = on_progress.as_mut() {
                cb(downloaded, total);
            }
        };
        let mut relay_ref: Option<&mut (dyn FnMut(u64, u64) + Send)> = Some(&mut relay);
        raw_fetch_whole_message(config, folder, uid, &mut relay_ref).await
    };

    let shared = result.map(std::sync::Arc::new);
    // Drop the registry entry BEFORE broadcasting: every follower is already
    // subscribed, and a caller arriving after this point must start a fresh fetch
    // rather than join one that is over.
    drop(guard);
    let _ = entry.done.send(shared.clone());
    shared
}

/// Wait on the leader's transfer, forwarding its byte progress meanwhile.
async fn follow_whole_message_fetch(
    mut done: tokio::sync::broadcast::Receiver<Result<std::sync::Arc<Vec<u8>>, String>>,
    mut progress: tokio::sync::watch::Receiver<(u64, u64)>,
    on_progress: &mut Option<&mut (dyn FnMut(u64, u64) + Send)>,
) -> Result<std::sync::Arc<Vec<u8>>, String> {
    let cancelled = || SHARED_FETCH_CANCELLED.to_string();
    loop {
        tokio::select! {
            settled = done.recv() => {
                let result = settled.unwrap_or_else(|_| Err(cancelled()));
                // Land the bar on 100% even when the transfer finished before
                // this follower was polled — a watch only keeps the latest value.
                if let (Ok(body), Some(cb)) = (&result, on_progress.as_mut()) {
                    let len = body.len() as u64;
                    cb(len, len);
                }
                return result;
            }
            changed = progress.changed() => {
                if changed.is_err() {
                    // Leader gone: its senders are dropped, so `recv` settles now
                    // instead of spinning on a permanently-ready `changed()`.
                    return done.recv().await.unwrap_or_else(|_| Err(cancelled()));
                }
                let (downloaded, total) = *progress.borrow_and_update();
                if let Some(cb) = on_progress.as_mut() {
                    cb(downloaded, total);
                }
            }
        }
    }
}

/// The actual `BODY.PEEK[]` transfer for one UID over a fresh raw-TCP connection.
/// Callers go through [`fetch_whole_message_shared`], never here directly.
async fn raw_fetch_whole_message(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    on_progress: &mut Option<&mut (dyn FnMut(u64, u64) + Send)>,
) -> Result<Vec<u8>, String> {
    let stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };
    let mut reader = BufReader::new(stream);

    // Read greeting (non-STARTTLS only — STARTTLS path already consumed it)
    if config.security != "starttls" {
        let mut line = String::new();
        reader.read_line(&mut line).await.map_err(|e| format!("greeting: {e}"))?;
    }

    // LOGIN
    let login_cmd = if config.auth_method == "oauth2" {
        let xoauth2 = format!("user={}\x01auth=Bearer {}\x01\x01", config.username, config.password);
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, xoauth2.as_bytes());
        format!("a1 AUTHENTICATE XOAUTH2 {b64}\r\n")
    } else {
        let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
        let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
        format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n")
    };
    raw_send_and_wait(&mut reader, login_cmd.as_bytes(), "a1").await?;

    // SELECT folder
    let select_cmd = format!("a2 SELECT \"{folder}\"\r\n");
    raw_send_and_wait(&mut reader, select_cmd.as_bytes(), "a2").await?;

    // FETCH the full body once for the single UID
    let fetch_cmd = format!("a3 UID FETCH {uid} BODY.PEEK[]\r\n");
    reader.get_mut().write_all(fetch_cmd.as_bytes()).await
        .map_err(|e| format!("FETCH write: {e}"))?;

    let raw_messages = raw_parse_fetch_responses_with_progress(
        &mut reader,
        "a3",
        on_progress,
        IMAP_SINGLE_MESSAGE_FETCH_TIMEOUT,
    )
    .await?;
    let _ = reader.get_mut().write_all(b"a4 LOGOUT\r\n").await;

    let raw_msg = raw_messages
        .into_iter()
        .next()
        .ok_or_else(|| format!("No message returned for UID {uid}"))?;
    Ok(raw_msg.body)
}

/// Resolve several inline CID images of ONE message with a single full-message
/// download, then match each Content-ID locally.
///
/// The batch CID resolver used to fetch `BODY.PEEK[]` once *per* image — each
/// opening a fresh connection and pulling the whole message. An email with N
/// inline images (signatures/newsletters with many embedded logos) therefore
/// re-downloaded the message N times. This fetches the body once, parses it, and
/// extracts every requested Content-ID from that single download.
///
/// Uses the raw-TCP path (no async-imap, no session pool): with DavMail
/// (Exchange/EWS → IMAP) the async-imap `BODY.PEEK[]` parser stalls without
/// yielding, defeating `tokio::time::timeout`; raw TCP + manual literal parsing
/// completes reliably (it is how the body reached the DB during sync).
///
/// Returns a map from normalized (bracket-stripped) Content-ID to the decoded
/// part contents. CIDs not found in the message are absent from the map.
pub async fn raw_fetch_cid_attachments_batch(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    content_ids: &[String],
) -> Result<std::collections::HashMap<String, Vec<u8>>, String> {
    log::debug!(
        "[raw_fetch_cid_batch] folder={folder} uid={uid} cids={}",
        content_ids.len()
    );

    // Shared with the attachment-download path: rendering inline images while
    // the same mail's attachments are downloading must not pull it twice.
    let raw_body = fetch_whole_message_shared(config, folder, uid, &mut None).await?;

    // Parse once and walk EVERY MIME part (attachments()/html_bodies() miss inline
    // parts — the same reason raw_fetch_cid_attachment iterates `parts` directly).
    let parser = MessageParser::default();
    let message = super::mail::parse(&parser, raw_body.as_slice())
        .ok_or_else(|| format!("mail-parser failed for UID {uid}"))?;

    let wanted: std::collections::HashSet<&str> = content_ids
        .iter()
        .map(|c| c.trim().trim_matches(|ch| ch == '<' || ch == '>'))
        .collect();

    let mut out: std::collections::HashMap<String, Vec<u8>> =
        std::collections::HashMap::with_capacity(content_ids.len());
    for part in &message.parts {
        let Some(part_cid) = part.content_id() else { continue };
        let norm = part_cid.trim().trim_matches(|ch| ch == '<' || ch == '>');
        if wanted.contains(norm) && !out.contains_key(norm) {
            out.insert(norm.to_string(), part.contents().to_vec());
        }
    }

    Ok(out)
}

/// Fetch several MIME parts of ONE message with a single full-message download,
/// then slice out each requested IMAP section locally.
///
/// DavMail (Exchange/EWS → IMAP) mangles per-part `BODY.PEEK[part_id]` fetches —
/// in practice it re-sends (nearly) the whole message for *each* part requested.
/// Downloading N attachments of a single email one part at a time therefore
/// transferred N × the message: minutes of wall-clock and enough bandwidth to
/// saturate the link and trip the offline detector. This fetches `BODY.PEEK[]`
/// exactly once via the raw-TCP path (immune to the async-imap parser hang),
/// parses it with mail-parser, and extracts every requested section from that
/// single download — so one email is always one message download.
///
/// Returns a map from the requested `part_id` (IMAP section string, e.g. "2" or
/// "1.2") to the decoded part contents. Sections not present in the message are
/// simply absent from the map.
pub async fn raw_fetch_message_parts(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    part_ids: &[String],
    mut on_progress: Option<&mut (dyn FnMut(u64, u64) + Send)>,
) -> Result<std::collections::HashMap<String, Vec<u8>>, String> {
    log::debug!(
        "[raw_fetch_message_parts] folder={folder} uid={uid} parts={}",
        part_ids.len()
    );

    // Shared with the inline-CID resolver: the reading pane and this download
    // must never pull the same message on two connections.
    let raw_body = fetch_whole_message_shared(config, folder, uid, &mut on_progress).await?;
    // Parse once and map IMAP section paths → mail-parser part index. Using the
    // same section builder as sync guarantees the part_id strings match what was
    // stored on the attachment rows.
    let parser = MessageParser::default();
    let message = super::mail::parse(&parser, raw_body.as_slice())
        .ok_or_else(|| format!("mail-parser failed for UID {uid}"))?;

    let section_map = build_imap_section_map(&message);
    let mut idx_by_section: std::collections::HashMap<&str, usize> =
        std::collections::HashMap::with_capacity(section_map.len());
    for (idx, section) in &section_map {
        idx_by_section.insert(section.as_str(), *idx);
    }

    let mut out: std::collections::HashMap<String, Vec<u8>> =
        std::collections::HashMap::with_capacity(part_ids.len());
    for part_id in part_ids {
        if out.contains_key(part_id) {
            continue;
        }
        if let Some(&idx) = idx_by_section.get(part_id.as_str()) {
            if let Some(part) = message.parts.get(idx) {
                out.insert(part_id.clone(), part.contents().to_vec());
            }
        } else {
            log::warn!("[raw_fetch_message_parts] section {part_id} not found in UID {uid}");
        }
    }

    Ok(out)
}

/// Download a single MIME part directly to a file via raw TCP, reporting real
/// byte-level progress.
///
/// Uses the raw-TCP path (like [`raw_fetch_cid_attachments_batch`]) which is immune to the
/// async-imap parser hang on large attachments. The IMAP literal `{size}` announces
/// the exact byte count of the part body up front, and we read it in chunks — so the
/// reported progress is genuine network progress, not synthetic milestones.
///
/// `on_progress(downloaded, total)` is invoked as bytes arrive; the caller is
/// responsible for any throttling (e.g. emitting only on whole-percent changes).
pub async fn raw_download_attachment_to_file<F>(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    part_id: &str,
    dest_path: &str,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    log::debug!("[raw_download_attachment] folder={folder} uid={uid} part={part_id}");

    let stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };
    let mut reader = BufReader::new(stream);

    // Read greeting (non-STARTTLS only — STARTTLS path already consumed it)
    if config.security != "starttls" {
        let mut line = String::new();
        reader.read_line(&mut line).await.map_err(|e| format!("greeting: {e}"))?;
    }

    // LOGIN
    let login_cmd = if config.auth_method == "oauth2" {
        let xoauth2 = format!("user={}\x01auth=Bearer {}\x01\x01", config.username, config.password);
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, xoauth2.as_bytes());
        format!("a1 AUTHENTICATE XOAUTH2 {b64}\r\n")
    } else {
        let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
        let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
        format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n")
    };
    raw_send_and_wait(&mut reader, login_cmd.as_bytes(), "a1").await?;

    // SELECT folder
    let select_cmd = format!("a2 SELECT \"{folder}\"\r\n");
    raw_send_and_wait(&mut reader, select_cmd.as_bytes(), "a2").await?;

    // FETCH only the requested MIME part
    let fetch_cmd = format!("a3 UID FETCH {uid} BODY.PEEK[{part_id}]\r\n");
    reader.get_mut().write_all(fetch_cmd.as_bytes()).await
        .map_err(|e| format!("FETCH write: {e}"))?;

    // Find the untagged "* n FETCH (... {size}" line that announces the literal.
    //
    // Time-to-first-byte here can be long: for a large MIME part the server must
    // read it from storage and re-encode it (base64) before it can emit the literal
    // size — tens of seconds for a 20 MB attachment on a slow server. Use the longer
    // fetch timeout, not the per-command timeout, or large attachments stall here.
    let literal_size = loop {
        let mut line = String::new();
        match tokio::time::timeout(IMAP_FETCH_TIMEOUT, reader.read_line(&mut line)).await {
            Ok(Ok(0)) => return Err("connection closed during FETCH".to_string()),
            Ok(Ok(_)) => {
                if line.starts_with("a3 NO") || line.starts_with("a3 BAD") {
                    return Err(format!("server rejected FETCH: {}", line.trim()));
                }
                if line.starts_with("a3 OK") {
                    return Err(format!("part {part_id} returned no data for UID {uid}"));
                }
                if line.starts_with("* ") && line.contains("FETCH") {
                    match extract_literal_size(&line) {
                        Some(size) => break size,
                        None => return Err(format!("part {part_id} not present in UID {uid}")),
                    }
                }
                // other untagged line (e.g. a stray FLAGS update) — keep reading
            }
            Ok(Err(e)) => return Err(format!("FETCH read: {e}")),
            Err(_) => return Err(format!(
                "FETCH header timed out after {}s — the server is taking too long to prepare this attachment",
                IMAP_FETCH_TIMEOUT.as_secs()
            )),
        }
    };

    // Read exactly `literal_size` bytes in 64 KiB chunks, reporting progress.
    // BufReader::read drains its internal buffer first, so this is correct even
    // though we just used read_line on the same reader.
    let total = literal_size as u64;
    on_progress(0, total);
    check_literal_size(literal_size)?;
    let mut buf: Vec<u8> = Vec::with_capacity(literal_size);
    let mut chunk = vec![0u8; 64 * 1024];
    let mut remaining = literal_size;
    while remaining > 0 {
        let want = remaining.min(chunk.len());
        let n = tokio::time::timeout(IMAP_FETCH_TIMEOUT, reader.read(&mut chunk[..want]))
            .await
            .map_err(|_| format!(
                "attachment download stalled (no data for {}s) — check your network connection",
                IMAP_FETCH_TIMEOUT.as_secs()
            ))?
            .map_err(|e| format!("attachment read: {e}"))?;
        if n == 0 {
            return Err("connection closed mid-attachment".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
        remaining -= n;
        on_progress((literal_size - remaining) as u64, total);
    }

    // Drain the trailing ")\r\n" and tagged completion, then LOGOUT, best-effort.
    let mut tail = String::new();
    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, reader.read_line(&mut tail)).await;
    let mut tagline = String::new();
    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, reader.read_line(&mut tagline)).await;
    let _ = reader.get_mut().write_all(b"a4 LOGOUT\r\n").await;

    // The literal is the Content-Transfer-Encoded part body. For base64 parts it is
    // base64 text with MIME line breaks — strip whitespace and decode. If decoding
    // fails (CTE 8bit/binary), the bytes are already the raw content.
    let decoded: Vec<u8> = match std::str::from_utf8(&buf) {
        Ok(s) => {
            let stripped: String = s.split_whitespace().collect();
            match base64::engine::general_purpose::STANDARD.decode(stripped.as_bytes()) {
                Ok(bytes) => bytes,
                Err(_) => buf,
            }
        }
        Err(_) => buf,
    };

    if let Some(parent) = std::path::Path::new(dest_path).parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Cannot create destination directory: {e}"))?;
    }
    std::fs::write(dest_path, &decoded)
        .map_err(|e| format!("Failed to write file: {e}"))?;

    Ok(())
}

/// Fetch a single MIME part by section via RAW TCP and return it base64-encoded.
///
/// Used for the attachment *preview* path. The async-imap based `fetch_attachment`
/// hangs on DavMail (Exchange/EWS → IMAP) because its response parser loops on
/// DavMail's `BODY[part]` framing. The raw-TCP path parses the literal manually
/// and is immune — it is the same mechanism the download-to-file path uses.
pub async fn raw_fetch_attachment_base64(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    part_id: &str,
) -> Result<String, String> {
    log::debug!("[raw_fetch_attachment_base64] folder={folder} uid={uid} part={part_id}");

    let stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };
    let mut reader = BufReader::new(stream);

    if config.security != "starttls" {
        let mut line = String::new();
        reader.read_line(&mut line).await.map_err(|e| format!("greeting: {e}"))?;
    }

    let login_cmd = if config.auth_method == "oauth2" {
        let xoauth2 = format!("user={}\x01auth=Bearer {}\x01\x01", config.username, config.password);
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, xoauth2.as_bytes());
        format!("a1 AUTHENTICATE XOAUTH2 {b64}\r\n")
    } else {
        let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
        let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
        format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n")
    };
    raw_send_and_wait(&mut reader, login_cmd.as_bytes(), "a1").await?;

    let select_cmd = format!("a2 SELECT \"{folder}\"\r\n");
    raw_send_and_wait(&mut reader, select_cmd.as_bytes(), "a2").await?;

    let fetch_cmd = format!("a3 UID FETCH {uid} BODY.PEEK[{part_id}]\r\n");
    reader.get_mut().write_all(fetch_cmd.as_bytes()).await
        .map_err(|e| format!("FETCH write: {e}"))?;

    let literal_size = loop {
        let mut line = String::new();
        match tokio::time::timeout(IMAP_FETCH_TIMEOUT, reader.read_line(&mut line)).await {
            Ok(Ok(0)) => return Err("connection closed during FETCH".to_string()),
            Ok(Ok(_)) => {
                if line.starts_with("a3 NO") || line.starts_with("a3 BAD") {
                    return Err(format!("server rejected FETCH: {}", line.trim()));
                }
                if line.starts_with("a3 OK") {
                    return Err(format!("part {part_id} returned no data for UID {uid}"));
                }
                if line.starts_with("* ") && line.contains("FETCH") {
                    match extract_literal_size(&line) {
                        Some(size) => break size,
                        None => return Err(format!("part {part_id} not present in UID {uid}")),
                    }
                }
            }
            Ok(Err(e)) => return Err(format!("FETCH read: {e}")),
            Err(_) => return Err(format!(
                "FETCH header timed out after {}s — the server is taking too long to prepare this attachment",
                IMAP_FETCH_TIMEOUT.as_secs()
            )),
        }
    };

    check_literal_size(literal_size)?;
    let mut buf: Vec<u8> = Vec::with_capacity(literal_size);
    let mut chunk = vec![0u8; 64 * 1024];
    let mut remaining = literal_size;
    while remaining > 0 {
        let want = remaining.min(chunk.len());
        let n = tokio::time::timeout(IMAP_FETCH_TIMEOUT, reader.read(&mut chunk[..want]))
            .await
            .map_err(|_| format!(
                "attachment fetch stalled (no data for {}s) — check your network connection",
                IMAP_FETCH_TIMEOUT.as_secs()
            ))?
            .map_err(|e| format!("attachment read: {e}"))?;
        if n == 0 {
            return Err("connection closed mid-attachment".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
        remaining -= n;
    }

    let mut tail = String::new();
    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, reader.read_line(&mut tail)).await;
    let mut tagline = String::new();
    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, reader.read_line(&mut tagline)).await;
    let _ = reader.get_mut().write_all(b"a4 LOGOUT\r\n").await;

    // The literal is the Content-Transfer-Encoded part body. For base64 parts it is
    // already base64 text (with MIME line breaks) — strip whitespace and return as-is.
    // For 8bit/binary CTE, re-encode the raw bytes to standard base64.
    let base64_str = match std::str::from_utf8(&buf) {
        Ok(s) => {
            let stripped: String = s.split_whitespace().collect();
            // Validate it's real base64; if not, re-encode the raw bytes.
            if !stripped.is_empty()
                && base64::engine::general_purpose::STANDARD.decode(stripped.as_bytes()).is_ok()
            {
                stripped
            } else {
                base64::engine::general_purpose::STANDARD.encode(&buf)
            }
        }
        Err(_) => base64::engine::general_purpose::STANDARD.encode(&buf),
    };

    Ok(base64_str)
}

/// Hard ceiling for a single raw-message fetch (bytes). A literal larger than this
/// is refused instead of allocated: the announced size is server-controlled, and
/// on a misbehaving server (DavMail) a bogus value would otherwise be turned
/// straight into a multi-gigabyte allocation.
const MAX_RAW_MESSAGE_BYTES: usize = 256 * 1024 * 1024;

fn check_literal_size(size: usize) -> Result<(), String> {
    if size > MAX_RAW_MESSAGE_BYTES {
        return Err(format!(
            "server announces {size} bytes, above the {}MB limit — refusing to fetch it",
            MAX_RAW_MESSAGE_BYTES / (1024 * 1024)
        ));
    }
    Ok(())
}

/// Fetch the raw RFC822 source of a single message by UID via RAW TCP, returned
/// base64url-encoded (no padding) — ready to hand straight back to APPEND.
///
/// Same rationale as [`raw_fetch_attachment_base64`]: the async-imap based
/// [`fetch_raw_message`] blows up on DavMail (Exchange/EWS → IMAP) because its
/// response parser loops on DavMail's `BODY[]` framing, growing the response
/// buffer without bound — a cross-account move of a few messages could eat all
/// RAM and swap. The raw-TCP path reads exactly the announced literal size and
/// stops.
///
/// Returning base64 from Rust also keeps the bytes intact end to end: the old
/// path went through `String::from_utf8_lossy` and was re-encoded in JS with
/// `TextEncoder`, which silently corrupts every non-UTF-8 (8bit/binary) message.
pub async fn raw_fetch_message_base64(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
) -> Result<String, String> {
    log::debug!("[raw_fetch_message_base64] folder={folder} uid={uid}");

    let stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };
    let mut reader = BufReader::new(stream);

    if config.security != "starttls" {
        let mut line = String::new();
        reader.read_line(&mut line).await.map_err(|e| format!("greeting: {e}"))?;
    }

    let login_cmd = if config.auth_method == "oauth2" {
        let xoauth2 = format!("user={}\x01auth=Bearer {}\x01\x01", config.username, config.password);
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, xoauth2.as_bytes());
        format!("a1 AUTHENTICATE XOAUTH2 {b64}\r\n")
    } else {
        let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
        let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
        format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n")
    };
    raw_send_and_wait(&mut reader, login_cmd.as_bytes(), "a1").await?;

    let select_cmd = format!("a2 SELECT \"{folder}\"\r\n");
    raw_send_and_wait(&mut reader, select_cmd.as_bytes(), "a2").await?;

    let fetch_cmd = format!("a3 UID FETCH {uid} BODY.PEEK[]\r\n");
    reader
        .get_mut()
        .write_all(fetch_cmd.as_bytes())
        .await
        .map_err(|e| format!("FETCH write: {e}"))?;

    let literal_size = loop {
        let mut line = String::new();
        match tokio::time::timeout(IMAP_FETCH_TIMEOUT, reader.read_line(&mut line)).await {
            Ok(Ok(0)) => return Err("connection closed during FETCH".to_string()),
            Ok(Ok(_)) => {
                if line.starts_with("a3 NO") || line.starts_with("a3 BAD") {
                    return Err(format!("server rejected FETCH: {}", line.trim()));
                }
                if line.starts_with("a3 OK") {
                    return Err(format!("message UID {uid} returned no data in {folder}"));
                }
                if line.starts_with("* ") && line.contains("FETCH") {
                    match extract_literal_size(&line) {
                        Some(size) => break size,
                        None => return Err(format!("message UID {uid} not present in {folder}")),
                    }
                }
            }
            Ok(Err(e)) => return Err(format!("FETCH read: {e}")),
            Err(_) => {
                return Err(format!(
                    "FETCH header timed out after {}s — the server is taking too long to serve this message",
                    IMAP_FETCH_TIMEOUT.as_secs()
                ))
            }
        }
    };


    check_literal_size(literal_size)?;
    let mut buf: Vec<u8> = Vec::with_capacity(literal_size);
    let mut chunk = vec![0u8; 64 * 1024];
    let mut remaining = literal_size;
    while remaining > 0 {
        let want = remaining.min(chunk.len());
        let n = tokio::time::timeout(IMAP_FETCH_TIMEOUT, reader.read(&mut chunk[..want]))
            .await
            .map_err(|_| {
                format!(
                    "message fetch stalled (no data for {}s) — check your network connection",
                    IMAP_FETCH_TIMEOUT.as_secs()
                )
            })?
            .map_err(|e| format!("message read: {e}"))?;
        if n == 0 {
            return Err("connection closed mid-message".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
        remaining -= n;
    }

    let mut tail = String::new();
    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, reader.read_line(&mut tail)).await;
    let mut tagline = String::new();
    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, reader.read_line(&mut tagline)).await;
    let _ = reader.get_mut().write_all(b"a4 LOGOUT\r\n").await;

    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&buf))
}

/// Fetch the raw RFC822 source of a single message by UID.
/// Returns the full message as a UTF-8 string (lossy conversion for non-UTF-8 bytes).
pub async fn fetch_raw_message(
    session: &mut ImapSession,
    folder: &str,
    uid: u32,
) -> Result<String, String> {
    tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let uid_str = uid.to_string();
    let fetches: Vec<_> = tokio::time::timeout(IMAP_FETCH_TIMEOUT, async {
        let stream = session
            .uid_fetch(&uid_str, "BODY.PEEK[]")
            .await
            .map_err(|e| format!("UID FETCH failed: {e}"))?;
        Ok::<_, String>(stream.collect::<Vec<_>>().await)
    })
    .await
    .map_err(|_| format!("UID FETCH raw message timed out after {}s — check your server settings or network connection", IMAP_FETCH_TIMEOUT.as_secs()))?
    ?
    .into_iter()
    .filter_map(|r| r.ok())
    .collect();

    let fetch = fetches
        .first()
        .ok_or_else(|| format!("Message UID {uid} not found in {folder}"))?;

    let raw = fetch
        .body()
        .ok_or_else(|| format!("No body for UID {uid}"))?;

    Ok(String::from_utf8_lossy(raw).to_string())
}

/// Decide whether this server honours `UID SEARCH n:*` range queries.
///
/// Returns `Some(true)`/`Some(false)` for a conclusive verdict, `None` when the
/// probe could not establish one (the caller then leaves its verdict unchanged).
/// See the call site for why the lower bound comes from a live enumeration.
async fn probe_range_search(session: &mut ImapSession, folder: &str) -> Option<bool> {
    let existing_uid = match tokio::time::timeout(
        IMAP_SEARCH_TIMEOUT,
        session.uid_search("1:* NOT DELETED"),
    )
    .await
    {
        Ok(Ok(uids)) => uids.into_iter().max()?,
        Ok(Err(e)) => {
            log::warn!("delta_check: range sanity probe enumeration failed on {folder}: {e}");
            return None;
        }
        Err(_) => {
            log::warn!("delta_check: range sanity probe enumeration timed out on {folder}");
            return None;
        }
    };

    let query = format!("{existing_uid}:* NOT DELETED");
    match tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&query)).await {
        Ok(Ok(uids)) => Some(uids.contains(&existing_uid)),
        Ok(Err(e)) => {
            log::warn!("delta_check: range sanity probe '{query}' failed on {folder}: {e}");
            None
        }
        Err(_) => {
            log::warn!("delta_check: range sanity probe '{query}' timed out on {folder}");
            None
        }
    }
}

/// Check multiple folders for new UIDs in a single IMAP session.
///
/// For each folder: SELECT, compare UIDVALIDITY, UID SEARCH for new messages.
/// This replaces N separate connections (status + fetch_new_uids per folder)
/// with a single connection that checks all folders.
pub async fn delta_check_folders(
    session: &mut ImapSession,
    folders: &[DeltaCheckRequest],
    skip_range_search: bool,
    since_probe_allowed: &HashSet<String>,
    run_range_sanity_probe: bool,
) -> Result<DeltaCheckOutcome, String> {
    let mut results = Vec::with_capacity(folders.len());
    // Only set once the range query is *proven* to drop results — either the
    // SINCE fallback found messages it missed, or the sanity probe below came
    // back empty for a range that cannot be empty. An empty range result on its
    // own is just "no new mail this cycle".
    let mut range_search_confirmed_unreliable = false;
    // Folders where a SINCE search actually went out, so the caller can restart
    // their probe clocks. Folders skipped, or served by the range query, keep the
    // clock they had.
    let mut since_probed_folders = Vec::new();
    // Latches as soon as the range query is proven broken mid-call, so the
    // remaining folders in this batch stop paying for it and get their SINCE
    // fallback unconditionally, exactly as they will from the next cycle on.
    let mut range_search_broken = skip_range_search;
    let mut range_probe_pending = run_range_sanity_probe && !skip_range_search;
    let mut range_probe_ran = false;

    for req in folders {
        let mailbox = match tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(&req.folder)).await {
            Ok(Ok(m)) => m,
            Ok(Err(e)) => {
                log::warn!("delta_check: SELECT {} failed: {e}", req.folder);
                continue;
            }
            Err(_) => {
                log::warn!("delta_check: SELECT {} timed out after {}s", req.folder, IMAP_CMD_TIMEOUT.as_secs());
                continue;
            }
        };

        // A missing UIDVALIDITY in the SELECT response means "the server didn't tell
        // us", NOT "it changed". Reporting a change here makes the caller purge and
        // re-download the whole folder (DavMail/Exchange omits it often enough under
        // load, and that is exactly how thousands of messages got wiped before).
        // Skip the folder for this cycle instead: no purge, no cursor movement.
        let Some(current_uidvalidity) = mailbox.uid_validity.filter(|v| *v > 0) else {
            log::warn!(
                "delta_check: {} reported no UIDVALIDITY — skipping folder this cycle (never treat as a change)",
                req.folder
            );
            continue;
        };
        let uidvalidity_changed = req.uidvalidity != 0 && current_uidvalidity != req.uidvalidity;

        if uidvalidity_changed {
            results.push(DeltaCheckResult {
                folder: req.folder.clone(),
                uidvalidity: current_uidvalidity,
                new_uids: vec![],
                uidvalidity_changed: true,
            });
            continue;
        }

        // UID SEARCH for messages newer than last_uid, excluding \Deleted flagged messages.
        // Skipped entirely once this server has confirmed it drops range results —
        // no point paying the round trip for a query we know will come back empty.
        let range_uids = if range_search_broken {
            vec![]
        } else {
            let query = format!("{}:* NOT DELETED", req.last_uid + 1);
            match tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&query)).await {
                Ok(Ok(uids)) => {
                    let mut result: Vec<u32> = uids.into_iter().filter(|&u| u > req.last_uid).collect();
                    result.sort();
                    result
                }
                Ok(Err(e)) => {
                    log::warn!("delta_check: UID SEARCH {} failed: {e}", req.folder);
                    vec![]
                }
                Err(_) => {
                    log::warn!("delta_check: UID SEARCH {} timed out after {}s", req.folder, IMAP_SEARCH_TIMEOUT.as_secs());
                    vec![]
                }
            }
        };

        // ---- One-shot range-search sanity probe (once per server per run) ----
        // Without this, `mark_no_range_search` can only ever latch at the moment
        // new mail happens to arrive: a server known to drop range results keeps
        // paying a doomed query on every folder of every cycle until then.
        //
        // The probe asks a question whose answer cannot be ambiguous. First
        // `1:*` enumerates the folder, which yields a UID that provably exists
        // *right now*; then that exact UID is used as the lower bound of a second
        // range. A healthy server must return at least it. Deriving the bound from
        // the live enumeration instead of our stored `last_uid` is what keeps an
        // expunged last message — routine in Drafts and Trash — from reading as a
        // broken server. Two SEARCHes, once per server per app run.
        if range_probe_pending && range_uids.is_empty() && mailbox.exists > 0 {
            // A `None` verdict (error, timeout, or an enumeration that came back
            // empty) proves nothing: leave the probe pending for a later folder
            // rather than condemning the server on a hiccup.
            if let Some(range_works) = probe_range_search(session, &req.folder).await {
                range_probe_pending = false;
                range_probe_ran = true;
                if range_works {
                    log::debug!("delta_check: range sanity probe OK on {}", req.folder);
                } else {
                    log::warn!(
                        "delta_check: range sanity probe on {} returned empty for a range containing a UID that exists — server drops UID range results",
                        req.folder
                    );
                    range_search_confirmed_unreliable = true;
                    range_search_broken = true;
                }
            }
        }

        // DavMail/Exchange fallback: if UID range search returns empty but we have a
        // last_sync_at, also try a SINCE date search. DavMail sometimes doesn't honour
        // `UID SEARCH n:*` range queries and silently returns an empty set even when
        // new messages have arrived.
        //
        // Where the range query works this is a backstop, not the detector, so the
        // caller rate-limits it per folder via `since_probe_allowed`. Where the range
        // query is broken it is the only thing finding mail and always runs.
        let since_allowed = range_search_broken || since_probe_allowed.contains(&req.folder);
        let new_uids = if range_uids.is_empty() && since_allowed {
            if let Some(last_sync_at) = req.last_sync_at {
                // Subtract one day as a safety margin for timezone/clock differences.
                let since_ts = last_sync_at - 86_400;
                let since_date = format_imap_date(since_ts);
                log::info!(
                    "delta_check: UID range search empty for {}, trying SINCE {} fallback",
                    req.folder, since_date
                );
                let since_query = format!("SINCE {since_date} NOT DELETED");
                since_probed_folders.push(req.folder.clone());
                match tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&since_query)).await {
                    Ok(Ok(uids)) => {
                        let mut result: Vec<u32> = uids.into_iter().filter(|&u| u > req.last_uid).collect();
                        result.sort();
                        if !result.is_empty() {
                            log::info!(
                                "delta_check: SINCE fallback found {} new UIDs for {}",
                                result.len(), req.folder
                            );
                            // Range search legitimately ran (not pre-skipped) and missed
                            // real messages SINCE caught — proof this server drops range
                            // results, not just "no new mail this cycle".
                            if !range_search_broken {
                                range_search_confirmed_unreliable = true;
                            }
                        }
                        result
                    }
                    Ok(Err(e)) => {
                        log::warn!("delta_check: SINCE fallback UID SEARCH {} failed: {e}", req.folder);
                        vec![]
                    }
                    Err(_) => {
                        log::warn!("delta_check: SINCE fallback UID SEARCH {} timed out", req.folder);
                        vec![]
                    }
                }
            } else {
                vec![]
            }
        } else {
            range_uids
        };

        results.push(DeltaCheckResult {
            folder: req.folder.clone(),
            uidvalidity: current_uidvalidity,
            new_uids,
            uidvalidity_changed: false,
        });
    }

    Ok(DeltaCheckOutcome {
        results,
        range_search_confirmed_unreliable,
        since_probed_folders,
        range_probe_ran,
    })
}

/// Search a folder: SELECT → UID SEARCH, returning UIDs and folder status without fetching bodies.
///
/// This is a lightweight alternative to `sync_folder` for callers that want to
/// fetch messages in smaller IPC-friendly chunks on the TypeScript side.
pub async fn search_folder(
    session: &mut ImapSession,
    folder: &str,
    since_date: Option<String>,
) -> Result<ImapFolderSearchResult, String> {
    // SELECT the folder
    let mailbox = tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let folder_status = folder_status_from_mailbox(
        folder,
        mailbox.uid_validity,
        mailbox.uid_next,
        mailbox.exists,
        mailbox.unseen,
        mailbox.highest_modseq,
    );

    // UID SEARCH with optional SINCE date filter (RFC 3501 §6.4.4).
    // NOT DELETED excludes messages marked for deletion but not yet expunged,
    // preventing re-import of zombie messages on the next sync.
    let search_query = match &since_date {
        Some(date) => format!("SINCE {date} NOT DELETED"),
        None => "NOT DELETED".to_string(),
    };
    let uids_raw = tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&search_query))
        .await
        .map_err(|_| format!("UID SEARCH {search_query} {folder} timed out after {}s — check your server settings or network connection", IMAP_SEARCH_TIMEOUT.as_secs()))?
        .map_err(|e| format!("UID SEARCH {search_query} {folder} failed: {e}"))?;

    let mut uids: Vec<u32> = uids_raw.into_iter().collect();
    uids.sort();

    log::info!(
        "IMAP search_folder {folder}: {} UIDs found (search={search_query}), uidvalidity={}",
        uids.len(),
        folder_status.uidvalidity,
    );

    Ok(ImapFolderSearchResult {
        uids,
        folder_status,
    })
}

/// Sync a folder in a single IMAP session: SELECT → UID SEARCH → batched UID FETCH.
///
/// When `since_date` is provided (format `DD-Mon-YYYY`), uses `UID SEARCH SINCE <date>`
/// to only fetch messages from that date onward, avoiding timeouts on large folders.
///
/// This avoids creating multiple TCP connections per folder (one for search,
/// one per batch for fetch) which causes connection storms on servers with
/// many folders.
pub async fn sync_folder(
    session: &mut ImapSession,
    folder: &str,
    batch_size: u32,
    since_date: Option<String>,
    trust: &AuthTrust,
) -> Result<ImapFolderSyncResult, String> {
    // SELECT the folder
    let mailbox = tokio::time::timeout(IMAP_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;

    let folder_status = folder_status_from_mailbox(
        folder,
        mailbox.uid_validity,
        mailbox.uid_next,
        mailbox.exists,
        mailbox.unseen,
        mailbox.highest_modseq,
    );

    // UID SEARCH with optional SINCE date filter (RFC 3501 §6.4.4).
    // NOT DELETED excludes messages marked for deletion but not yet expunged.
    let search_query = match &since_date {
        Some(date) => format!("SINCE {date} NOT DELETED"),
        None => "NOT DELETED".to_string(),
    };
    let uids_raw = tokio::time::timeout(IMAP_SEARCH_TIMEOUT, session.uid_search(&search_query))
        .await
        .map_err(|_| format!("UID SEARCH {search_query} {folder} timed out after {}s — check your server settings or network connection", IMAP_SEARCH_TIMEOUT.as_secs()))?
        .map_err(|e| format!("UID SEARCH {search_query} {folder} failed: {e}"))?;

    let mut uids: Vec<u32> = uids_raw.into_iter().collect();
    uids.sort();

    log::info!(
        "IMAP sync_folder {folder}: {} UIDs found (search={search_query}), uidvalidity={}, batch_size={}",
        uids.len(),
        folder_status.uidvalidity,
        batch_size,
    );

    if uids.is_empty() {
        return Ok(ImapFolderSyncResult {
            uids,
            messages: vec![],
            folder_status,
        });
    }

    // Fetch in batches on the SAME session
    let parser = MessageParser::default();
    let mut all_messages = Vec::new();
    let bs = batch_size as usize;

    for chunk in uids.chunks(bs) {
        let uid_set: String = chunk
            .iter()
            .map(|u| u.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let fetches = tokio::time::timeout(IMAP_FETCH_TIMEOUT, async {
            let stream = session
                .uid_fetch(&uid_set, "UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[]")
                .await
                .map_err(|e| format!("UID FETCH for search results failed: {e}"))?;
            Ok::<_, String>(stream.collect::<Vec<_>>().await)
        })
        .await
        .map_err(|_| format!("UID FETCH {folder} timed out after {}s — check your server settings or network connection", IMAP_FETCH_TIMEOUT.as_secs()))?;

        let raw_fetches: Vec<_> = fetches?;
        for r in raw_fetches {
            match r {
                Ok(f) => {
                    let uid = match f.uid {
                        Some(u) => u,
                        None => { log::warn!("IMAP sync_folder {folder}: response missing UID"); continue; }
                    };
                    let raw = match f.body() {
                        Some(b) => b,
                        None => { log::warn!("IMAP sync_folder {folder}: UID {uid} has no body"); continue; }
                    };
                    let raw_size = f.size.unwrap_or(raw.len() as u32);
                    let flags: Vec<_> = f.flags().collect();

                    // Skip messages marked \Deleted but not yet expunged
                    if flags.iter().any(|fl| matches!(fl, Flag::Deleted)) {
                        log::debug!("IMAP sync_folder {folder}: skipping UID {uid} — has \\Deleted flag");
                        continue;
                    }

                    let is_read = flags.iter().any(|fl| matches!(fl, Flag::Seen));
                    let is_starred = flags.iter().any(|fl| matches!(fl, Flag::Flagged));
                    let is_draft = flags.iter().any(|fl| matches!(fl, Flag::Draft));
                    let internal_date = f.internal_date().map(|dt| dt.timestamp());

                    match parse_message(&parser, raw, uid, folder, raw_size, is_read, is_starred, is_draft, internal_date, trust) {
                        Ok(msg) => all_messages.push(msg),
                        Err(e) => log::warn!("sync_folder: failed to parse UID {uid}: {e}"),
                    }
                }
                Err(e) => log::warn!("IMAP sync_folder fetch stream error in {folder}: {e}"),
            }
        }
    }

    log::info!("IMAP sync_folder {folder}: fetched {} messages", all_messages.len());

    Ok(ImapFolderSyncResult {
        uids,
        messages: all_messages,
        folder_status,
    })
}

/// Test IMAP connectivity: connect, login, list, logout.
pub async fn test_connection(config: &ImapConfig) -> Result<String, String> {
    let mut session = connect(config).await?;

    // Try listing folders to verify access
    let count = tokio::time::timeout(IMAP_CMD_TIMEOUT, async {
        let names = session
            .list(Some(""), Some("*"))
            .await
            .map_err(|e| format!("LIST failed: {e}"))?;
        Ok::<_, String>(names.collect::<Vec<_>>().await.len())
    })
    .await
    .map_err(|_| format!("LIST timed out after {}s — check your server settings or network connection", IMAP_CMD_TIMEOUT.as_secs()))?
    ?;

    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, session.logout()).await;

    Ok(format!(
        "Connected successfully. Found {} folder(s).",
        count
    ))
}

/// Enumerate all non-deleted UIDs in a folder over a FRESH raw connection.
///
/// The pooled async-imap `UID SEARCH` is unreliable on DavMail/Exchange: it can
/// return a truncated set, silently hiding messages from the reconcile so they
/// are never fetched. A fresh raw connection returns the authoritative list, so
/// the self-healing reconcile enumerates through here. Bounded by the per-read
/// timeouts in `raw_send_and_wait`, so it cannot hang the sync.
pub async fn raw_search_uids(config: &ImapConfig, folder: &str) -> Result<Vec<u32>, String> {
    let stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };
    let mut reader = BufReader::new(stream);

    if config.security != "starttls" {
        let mut line = String::new();
        reader.read_line(&mut line).await.map_err(|e| format!("greeting: {e}"))?;
    }

    let login_cmd = if config.auth_method == "oauth2" {
        let xoauth2 = format!("user={}\x01auth=Bearer {}\x01\x01", config.username, config.password);
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, xoauth2.as_bytes());
        format!("a1 AUTHENTICATE XOAUTH2 {b64}\r\n")
    } else {
        let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
        let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
        format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n")
    };
    raw_send_and_wait(&mut reader, login_cmd.as_bytes(), "a1").await?;

    let select_cmd = format!("a2 SELECT \"{folder}\"\r\n");
    raw_send_and_wait(&mut reader, select_cmd.as_bytes(), "a2").await?;

    let search_response =
        raw_send_and_wait(&mut reader, b"a3 UID SEARCH NOT DELETED\r\n", "a3").await?;
    let _ = reader.get_mut().write_all(b"a4 LOGOUT\r\n").await;

    // Untagged result: "* SEARCH 12 34 56 ..." (possibly across several lines).
    let mut uids = Vec::new();
    for line in search_response.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("* SEARCH") {
            for tok in rest.split_whitespace() {
                if let Ok(u) = tok.parse::<u32>() {
                    uids.push(u);
                }
            }
        }
    }
    log::info!("RAW UID SEARCH {folder}: {} uids", uids.len());
    Ok(uids)
}

/// Raw IMAP fetch: connect via raw TCP/TLS (bypassing async-imap),
/// authenticate, SELECT folder, UID FETCH with full body, parse responses.
///
/// This is a fallback for servers where async-imap fails to parse responses
/// (e.g. Mailo with non-standard flags like `Sent` without backslash).
pub async fn raw_fetch_messages(
    config: &ImapConfig,
    folder: &str,
    uid_range: &str,
) -> Result<ImapFetchResult, String> {
    // Wrap the whole operation in a hard wall-clock budget. Any hang — connect,
    // TLS handshake, login, SELECT or a runaway body read — aborts here instead
    // of freezing the sync. The "literal stalled" wording is recognised by the
    // TS layer (isUnfetchableMessageError) so an offending message is isolated
    // and skipped rather than retried forever.
    //
    // The budget scales with the batch size so that when the TS layer recurses
    // down to a single poison UID, that UID is abandoned quickly (~base) instead
    // of waiting the full large-batch budget at every recursion level.
    // 8s/UID: DavMail serves attachment-heavy messages at ~9s each when the
    // link is busy; a tighter budget killed healthy batches, and every kill
    // re-downloads both halves (field-observed as multi-minute sync stalls).
    let uid_count = uid_range.split(',').filter(|s| !s.trim().is_empty()).count().max(1);
    let budget = std::cmp::min(
        RAW_FETCH_TOTAL_TIMEOUT,
        Duration::from_secs(20 + uid_count as u64 * 8),
    );
    match tokio::time::timeout(
        budget,
        raw_fetch_messages_inner(config, folder, uid_range),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(format!(
            "raw fetch for {folder} UIDs {uid_range}: literal stalled (exceeded {}s budget)",
            budget.as_secs()
        )),
    }
}

async fn raw_fetch_messages_inner(
    config: &ImapConfig,
    folder: &str,
    uid_range: &str,
) -> Result<ImapFetchResult, String> {
    log::info!("RAW IMAP FETCH: connecting to {}:{} for folder {folder}, UIDs {uid_range}", config.host, config.port);

    // Connect
    let stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };

    let mut reader = BufReader::new(stream);

    // Read greeting (for non-STARTTLS)
    if config.security != "starttls" {
        let mut line = String::new();
        reader.read_line(&mut line).await.map_err(|e| format!("greeting: {e}"))?;
    }

    // LOGIN
    let login_cmd = if config.auth_method == "oauth2" {
        // XOAUTH2: AUTHENTICATE XOAUTH2 <base64>
        let xoauth2 = format!("user={}\x01auth=Bearer {}\x01\x01", config.username, config.password);
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, xoauth2.as_bytes());
        format!("a1 AUTHENTICATE XOAUTH2 {b64}\r\n")
    } else {
        // RFC 3501: backslash and double-quote must be escaped in quoted strings
        let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
        let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
        format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n")
    };
    raw_send_and_wait(&mut reader, login_cmd.as_bytes(), "a1").await?;

    // SELECT
    let select_cmd = format!("a2 SELECT \"{folder}\"\r\n");
    let select_response = raw_send_and_wait(&mut reader, select_cmd.as_bytes(), "a2").await?;

    // Parse SELECT response for UIDVALIDITY, EXISTS, UNSEEN
    let mut exists = 0u32;
    let mut uidvalidity = 0u32;
    let mut unseen = 0u32;
    for line in select_response.lines() {
        if let Some(n) = parse_untagged_number(line, "EXISTS") {
            exists = n;
        }
        if line.contains("[UIDVALIDITY") {
            if let Some(v) = extract_bracket_number(line, "UIDVALIDITY") {
                uidvalidity = v;
            }
        }
        if line.contains("[UNSEEN") {
            if let Some(v) = extract_bracket_number(line, "UNSEEN") {
                unseen = v;
            }
        }
    }

    let folder_status = ImapFolderStatus {
        uidvalidity,
        uidnext: 0,
        exists,
        unseen,
        highest_modseq: None,
    };

    // UID FETCH with full body
    let fetch_cmd = format!("a3 UID FETCH {uid_range} (UID FLAGS INTERNALDATE BODY.PEEK[])\r\n");
    reader.get_mut().write_all(fetch_cmd.as_bytes()).await
        .map_err(|e| format!("FETCH write: {e}"))?;

    // Parse FETCH responses with literal handling
    let raw_messages =
        raw_parse_fetch_responses(&mut reader, "a3", IMAP_BULK_FETCH_LINE_TIMEOUT).await?;

    log::info!("RAW IMAP FETCH {folder}: parsed {} raw messages", raw_messages.len());

    // Parse each raw message
    let parser = MessageParser::default();
    let trust = AuthTrust::from_config(config);
    let mut messages = Vec::new();

    for raw_msg in &raw_messages {
        match parse_message(
            &parser,
            &raw_msg.body,
            raw_msg.uid,
            folder,
            raw_msg.body.len() as u32,
            raw_msg.is_read,
            raw_msg.is_starred,
            raw_msg.is_draft,
            raw_msg.internal_date,
            &trust,
        ) {
            Ok(msg) => messages.push(msg),
            Err(e) => log::warn!("RAW FETCH: failed to parse UID {}: {e}", raw_msg.uid),
        }
    }

    // LOGOUT
    let _ = reader.get_mut().write_all(b"a4 LOGOUT\r\n").await;

    Ok(ImapFetchResult { messages, folder_status })
}

/// Fetch ONLY the List-Unsubscribe headers for a UID range.
///
/// Backfill path for messages synced before `extract_raw_header` existed: their
/// bodies are already cached locally, so re-running the full `BODY.PEEK[]` fetch
/// would re-download the whole mailbox.
///
/// `whole_header = false` asks for `HEADER.FIELDS (LIST-UNSUBSCRIBE …)`, a few
/// hundred bytes per message. DavMail answers that with an EMPTY literal — it
/// serves HEADER.FIELDS from a fixed set of EWS-mapped properties that does not
/// include List-Unsubscribe (field-checked: `SUBJECT` comes back, this one does
/// not) — so the caller probes and retries with `whole_header = true`, which
/// fetches the full header block (~12 KB/message there) and really does carry
/// it. Both forms are parsed by the same header-block parser.
///
/// Size guard: DavMail is also known to mangle per-part `BODY.PEEK[<section>]`
/// fetches into something close to the whole message (see
/// `fetch_attachment_via_raw`). A literal larger than a header block could
/// plausibly be aborts the fetch with a recognisable error instead of quietly
/// pulling megabytes per message.
pub async fn raw_fetch_list_headers(
    config: &ImapConfig,
    folder: &str,
    uid_range: &str,
    whole_header: bool,
) -> Result<Vec<ImapListHeaders>, String> {
    let uid_count = uid_range.split(',').filter(|s| !s.trim().is_empty()).count().max(1);
    // Header fields are near-instant; a full header block is not — DavMail
    // serves one per ~2.4s (measured), so the whole-header form gets a far
    // larger per-UID allowance or every batch would time out.
    let per_uid = if whole_header { 4 } else { 1 };
    let budget = std::cmp::min(
        RAW_FETCH_TOTAL_TIMEOUT,
        Duration::from_secs(20 + uid_count as u64 * per_uid),
    );
    match tokio::time::timeout(
        budget,
        raw_fetch_list_headers_inner(config, folder, uid_range, whole_header),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(format!(
            "list-header fetch for {folder} UIDs {uid_range}: literal stalled (exceeded {}s budget)",
            budget.as_secs()
        )),
    }
}

/// Largest plausible response for a two-field `HEADER.FIELDS` fetch. Anything
/// above this means the server ignored the section and is serving the message.
const LIST_HEADER_FIELDS_MAX_LITERAL: usize = 8 * 1024;
/// Largest plausible FULL header block. Long Received/DKIM chains reach tens of
/// KB (DavMail: ~15 KB observed); a megabyte means a mangled body fetch.
const LIST_HEADER_WHOLE_MAX_LITERAL: usize = 512 * 1024;

async fn raw_fetch_list_headers_inner(
    config: &ImapConfig,
    folder: &str,
    uid_range: &str,
    whole_header: bool,
) -> Result<Vec<ImapListHeaders>, String> {
    let stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };

    let mut reader = BufReader::new(stream);

    if config.security != "starttls" {
        let mut line = String::new();
        reader.read_line(&mut line).await.map_err(|e| format!("greeting: {e}"))?;
    }

    let login_cmd = if config.auth_method == "oauth2" {
        let xoauth2 = format!("user={}\x01auth=Bearer {}\x01\x01", config.username, config.password);
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, xoauth2.as_bytes());
        format!("a1 AUTHENTICATE XOAUTH2 {b64}\r\n")
    } else {
        let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
        let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
        format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n")
    };
    raw_send_and_wait(&mut reader, login_cmd.as_bytes(), "a1").await?;

    let select_cmd = format!("a2 EXAMINE \"{folder}\"\r\n");
    raw_send_and_wait(&mut reader, select_cmd.as_bytes(), "a2").await?;

    let section = if whole_header {
        "HEADER".to_string()
    } else {
        "HEADER.FIELDS (LIST-UNSUBSCRIBE LIST-UNSUBSCRIBE-POST)".to_string()
    };
    let fetch_cmd = format!("a3 UID FETCH {uid_range} (UID BODY.PEEK[{section}])\r\n");
    reader
        .get_mut()
        .write_all(fetch_cmd.as_bytes())
        .await
        .map_err(|e| format!("FETCH write: {e}"))?;

    let fetched =
        raw_parse_fetch_responses(&mut reader, "a3", IMAP_BULK_FETCH_LINE_TIMEOUT).await?;

    let _ = reader.get_mut().write_all(b"a4 LOGOUT\r\n").await;

    let max_literal = if whole_header {
        LIST_HEADER_WHOLE_MAX_LITERAL
    } else {
        LIST_HEADER_FIELDS_MAX_LITERAL
    };
    let mut out = Vec::with_capacity(fetched.len());
    for msg in &fetched {
        if msg.body.len() > max_literal {
            return Err(format!(
                "list-header fetch for {folder}: server ignored HEADER.FIELDS \
                 (UID {} returned {} bytes) — aborting to avoid re-downloading bodies",
                msg.uid,
                msg.body.len()
            ));
        }
        let (unsub, post) = parse_list_header_block(&msg.body);
        out.push(ImapListHeaders {
            uid: msg.uid,
            list_unsubscribe: unsub,
            list_unsubscribe_post: post,
        });
    }

    log::info!(
        "list-header fetch {folder} ({}): {} UIDs, {} with List-Unsubscribe",
        if whole_header { "full header" } else { "header fields" },
        out.len(),
        out.iter().filter(|h| h.list_unsubscribe.is_some()).count()
    );

    Ok(out)
}

/// Parse a `HEADER.FIELDS` literal into the two List-Unsubscribe values,
/// unfolding RFC 5322 continuation lines.
fn parse_list_header_block(body: &[u8]) -> (Option<String>, Option<String>) {
    let text = String::from_utf8_lossy(body);
    let mut unsub: Option<String> = None;
    let mut post: Option<String> = None;
    // Which header the current (possibly folded) line belongs to.
    let mut current: Option<bool> = None; // Some(true) = List-Unsubscribe

    for line in text.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            current = None;
            continue;
        }
        let folded = line.starts_with(' ') || line.starts_with('\t');
        if folded {
            let cont = line.trim();
            match current {
                Some(true) => {
                    if let Some(v) = unsub.as_mut() {
                        v.push(' ');
                        v.push_str(cont);
                    }
                }
                Some(false) => {
                    if let Some(v) = post.as_mut() {
                        v.push(' ');
                        v.push_str(cont);
                    }
                }
                None => {}
            }
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            current = None;
            continue;
        };
        let name = name.trim();
        let value = value.trim().to_string();
        if name.eq_ignore_ascii_case("List-Unsubscribe") {
            unsub = Some(value);
            current = Some(true);
        } else if name.eq_ignore_ascii_case("List-Unsubscribe-Post") {
            post = Some(value);
            current = Some(false);
        } else {
            current = None;
        }
    }

    (
        unsub.filter(|v| !v.is_empty()),
        post.filter(|v| !v.is_empty()),
    )
}

/// Raw IMAP diagnostic: connect via raw TCP/TLS (bypassing async-imap),
/// authenticate, SELECT folder, FETCH, and return raw server response.
/// This helps diagnose servers that async-imap can't parse.
pub async fn raw_fetch_diagnostic(
    config: &ImapConfig,
    folder: &str,
    uid_range: &str,
) -> Result<String, String> {
    // Connect and wrap in our ImapStream
    let mut stream = if config.security == "starttls" {
        raw_connect_starttls(config).await?
    } else {
        connect_stream(config).await?
    };

    let mut buf = vec![0u8; 16384];
    let mut output = String::new();

    // Read greeting (for non-STARTTLS)
    if config.security != "starttls" {
        let n = stream.read(&mut buf).await.map_err(|e| format!("greeting: {e}"))?;
        output.push_str(&format!("S: {}", String::from_utf8_lossy(&buf[..n])));
    }

    // LOGIN — RFC 3501: escape backslash and double-quote in quoted strings
    let esc_user = config.username.replace('\\', "\\\\").replace('"', "\\\"");
    let esc_pass = config.password.replace('\\', "\\\\").replace('"', "\\\"");
    let login_cmd = format!("a1 LOGIN \"{esc_user}\" \"{esc_pass}\"\r\n");
    stream.write_all(login_cmd.as_bytes()).await.map_err(|e| format!("LOGIN: {e}"))?;
    let n = stream.read(&mut buf).await.map_err(|e| format!("LOGIN read: {e}"))?;
    output.push_str(&format!("S: {}", String::from_utf8_lossy(&buf[..n])));

    // SELECT
    let select_cmd = format!("a2 SELECT \"{folder}\"\r\n");
    stream.write_all(select_cmd.as_bytes()).await.map_err(|e| format!("SELECT: {e}"))?;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let n = stream.read(&mut buf).await.map_err(|e| format!("SELECT read: {e}"))?;
    output.push_str(&format!("S: {}", String::from_utf8_lossy(&buf[..n])));

    // UID FETCH — just get UID and FLAGS first (small response)
    let fetch_cmd = format!("a3 UID FETCH {uid_range} (UID FLAGS)\r\n");
    stream.write_all(fetch_cmd.as_bytes()).await.map_err(|e| format!("FETCH: {e}"))?;

    let mut fetch_response = String::new();
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        match tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut buf)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                fetch_response.push_str(&String::from_utf8_lossy(&buf[..n]));
                if fetch_response.contains("a3 OK") || fetch_response.contains("a3 NO") || fetch_response.contains("a3 BAD") {
                    break;
                }
            }
            Ok(Err(e)) => { fetch_response.push_str(&format!("[read error: {e}]")); break; }
            Err(_) => { fetch_response.push_str("[timeout]"); break; }
        }
    }
    output.push_str(&format!("FETCH response:\n{fetch_response}"));

    let _ = stream.write_all(b"a4 LOGOUT\r\n").await;

    log::info!("RAW IMAP DIAGNOSTIC for {folder}:\n{output}");

    Ok(output)
}

// ---------- Raw TCP helpers ----------

/// Intermediate struct for a raw-parsed IMAP message before mail-parser processing.
struct RawFetchedMessage {
    uid: u32,
    is_read: bool,
    is_starred: bool,
    is_draft: bool,
    internal_date: Option<i64>,
    body: Vec<u8>,
}

/// Connect via STARTTLS for raw TCP operations.
async fn raw_connect_starttls(config: &ImapConfig) -> Result<ImapStream, String> {
    let addr = (&*config.host, config.port);
    let mut tcp = tokio::time::timeout(TCP_CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| format!(
            "TCP connect to {}:{} timed out after {}s — check your server settings or network connection",
            config.host, config.port, TCP_CONNECT_TIMEOUT.as_secs()
        ))?
        .map_err(|e| format!("TCP: {e}"))?;
    configure_tcp_socket(&tcp);
    let mut tmp = vec![0u8; 4096];
    let _ = tokio::time::timeout(IMAP_CMD_TIMEOUT, tcp.read(&mut tmp)).await; // consume greeting
    tcp.write_all(b"a0 STARTTLS\r\n").await.map_err(|e| format!("STARTTLS: {e}"))?;
    let n = tokio::time::timeout(IMAP_CMD_TIMEOUT, tcp.read(&mut tmp))
        .await
        .map_err(|_| format!(
            "STARTTLS response timed out after {}s — check your server settings or network connection",
            IMAP_CMD_TIMEOUT.as_secs()
        ))?
        .map_err(|e| format!("STARTTLS resp: {e}"))?;
    let resp = String::from_utf8_lossy(&tmp[..n]);
    if !resp.contains("OK") {
        return Err(format!("STARTTLS rejected: {resp}"));
    }
    let nc = build_tls_connector(config.accept_invalid_certs)?;
    let tc = tokio_native_tls::TlsConnector::from(nc);
    let tls = tokio::time::timeout(TLS_HANDSHAKE_TIMEOUT, tc.connect(&config.host, tcp))
        .await
        .map_err(|_| format!(
            "TLS handshake timed out after {}s — check your server settings or network connection",
            TLS_HANDSHAKE_TIMEOUT.as_secs()
        ))?
        .map_err(|e| format!("TLS: {e}"))?;
    Ok(ImapStream::Tls(tls))
}

/// Send a command and read all response lines until the tagged response (e.g. "a1 OK ...").
async fn raw_send_and_wait(
    reader: &mut tokio::io::BufReader<ImapStream>,
    cmd: &[u8],
    tag: &str,
) -> Result<String, String> {
    reader.get_mut().write_all(cmd).await
        .map_err(|e| format!("{tag} write: {e}"))?;

    let mut response = String::new();
    let tag_ok = format!("{tag} OK");
    let tag_no = format!("{tag} NO");
    let tag_bad = format!("{tag} BAD");

    loop {
        let mut line = String::new();
        match tokio::time::timeout(IMAP_RAW_CMD_TIMEOUT, reader.read_line(&mut line)).await {
            Ok(Ok(0)) => return Err(format!("{tag}: connection closed")),
            Ok(Ok(_)) => {
                response.push_str(&line);
                if line.starts_with(&tag_ok) {
                    return Ok(response);
                }
                if line.starts_with(&tag_no) || line.starts_with(&tag_bad) {
                    return Err(format!("{tag} failed: {line}"));
                }
            }
            Ok(Err(e)) => return Err(format!("{tag} read: {e}")),
            Err(_) => return Err(format!(
                "{tag}: timed out after {}s",
                IMAP_RAW_CMD_TIMEOUT.as_secs()
            )),
        }
    }
}

/// Parse untagged responses like "* 3 EXISTS" → 3
fn parse_untagged_number(line: &str, keyword: &str) -> Option<u32> {
    // Format: "* <number> <KEYWORD>"
    let trimmed = line.trim();
    if !trimmed.starts_with("* ") || !trimmed.ends_with(keyword) {
        return None;
    }
    let middle = trimmed[2..trimmed.len() - keyword.len()].trim();
    middle.parse().ok()
}

/// Extract a number from bracket notation like "[UIDVALIDITY 12345]"
fn extract_bracket_number(line: &str, keyword: &str) -> Option<u32> {
    let pattern = format!("[{keyword} ");
    if let Some(start) = line.find(&pattern) {
        let after = &line[start + pattern.len()..];
        if let Some(end) = after.find(']') {
            return after[..end].trim().parse().ok();
        }
    }
    None
}

/// Read exactly `size` bytes from the reader, aborting if no data arrives for
/// `idle`. Unlike a plain `read_exact`, this caps *stalls* (DavMail/Exchange
/// sometimes starts streaming a message body then hangs indefinitely, which
/// would otherwise freeze the whole folder sync) without penalising large
/// bodies that arrive slowly but steadily — the idle window resets on every
/// chunk actually received.
async fn read_literal_with_idle_timeout(
    reader: &mut tokio::io::BufReader<ImapStream>,
    size: usize,
    idle: std::time::Duration,
) -> Result<Vec<u8>, String> {
    read_literal_with_progress(reader, size, idle, &mut None).await
}

/// Like [`read_literal_with_idle_timeout`], reporting `(bytes_read, total)`
/// after every chunk when a callback is supplied — used by the attachment batch
/// download so the UI shows genuine network progress during the (single) large
/// full-message fetch.
async fn read_literal_with_progress(
    reader: &mut tokio::io::BufReader<ImapStream>,
    size: usize,
    idle: std::time::Duration,
    on_progress: &mut Option<&mut (dyn FnMut(u64, u64) + Send)>,
) -> Result<Vec<u8>, String> {
    check_literal_size(size)?;
    let mut buf = vec![0u8; size];
    let mut filled = 0;
    if let Some(cb) = on_progress.as_mut() {
        cb(0, size as u64);
    }
    while filled < size {
        let n = tokio::time::timeout(idle, reader.read(&mut buf[filled..]))
            .await
            .map_err(|_| format!(
                "literal stalled: no data for {}s ({}/{} bytes)",
                idle.as_secs(), filled, size
            ))?
            .map_err(|e| format!("literal read: {e}"))?;
        if n == 0 {
            return Err(format!("connection closed mid-literal ({filled}/{size} bytes)"));
        }
        filled += n;
        if let Some(cb) = on_progress.as_mut() {
            cb(filled as u64, size as u64);
        }
    }
    Ok(buf)
}

/// Parse IMAP FETCH responses with literal support ({size}\r\n...data...).
///
/// IMAP FETCH response format:
/// ```text
/// * 1 FETCH (UID 1 FLAGS (\Seen) INTERNALDATE "16-Feb-2026 12:00:00 +0000" BODY[] {1234}
/// <1234 bytes of raw email data>
/// )
/// a3 OK UID FETCH done
/// ```
async fn raw_parse_fetch_responses(
    reader: &mut tokio::io::BufReader<ImapStream>,
    tag: &str,
    line_timeout: Duration,
) -> Result<Vec<RawFetchedMessage>, String> {
    raw_parse_fetch_responses_with_progress(reader, tag, &mut None, line_timeout).await
}

/// Like [`raw_parse_fetch_responses`], reporting byte-level progress of each
/// message literal via the optional callback.
async fn raw_parse_fetch_responses_with_progress(
    reader: &mut tokio::io::BufReader<ImapStream>,
    tag: &str,
    on_progress: &mut Option<&mut (dyn FnMut(u64, u64) + Send)>,
    line_timeout: Duration,
) -> Result<Vec<RawFetchedMessage>, String> {
    let mut messages: Vec<RawFetchedMessage> = Vec::new();
    let tag_ok = format!("{tag} OK");
    let tag_no = format!("{tag} NO");
    let tag_bad = format!("{tag} BAD");

    loop {
        let mut line = String::new();
        match tokio::time::timeout(line_timeout, reader.read_line(&mut line)).await {
            Ok(Ok(0)) => return Err("Connection closed during FETCH".to_string()),
            Ok(Ok(_)) => {
                // Check for tagged response (end of FETCH)
                if line.starts_with(&tag_ok) {
                    break;
                }
                if line.starts_with(&tag_no) || line.starts_with(&tag_bad) {
                    return Err(format!("FETCH failed: {line}"));
                }

                // Check for untagged FETCH response: "* <seq> FETCH (...)"
                if !line.starts_with("* ") || !line.contains("FETCH") {
                    continue;
                }

                // Parse UID from the response line
                let uid = extract_fetch_uid(&line).unwrap_or(0);
                if uid == 0 {
                    log::warn!("RAW FETCH: could not parse UID from: {}", line.trim());
                    // Still need to consume any literal
                    if let Some(literal_size) = extract_literal_size(&line) {
                        read_literal_with_idle_timeout(reader, literal_size, IMAP_CMD_TIMEOUT)
                            .await
                            .map_err(|e| format!("discard literal: {e}"))?;
                    }
                    continue;
                }

                // Parse flags
                let flags_str = extract_flags_from_fetch(&line);
                let is_read = flags_str.contains("\\Seen");
                let is_starred = flags_str.contains("\\Flagged");
                let is_draft = flags_str.contains("\\Draft");

                // Parse INTERNALDATE
                let internal_date = extract_internal_date(&line);

                // Check for literal: {size}
                if let Some(literal_size) = extract_literal_size(&line) {
                    // Read exactly `literal_size` bytes, but abort if the stream
                    // stalls (DavMail hang) instead of blocking the folder forever.
                    let body = read_literal_with_progress(reader, literal_size, IMAP_CMD_TIMEOUT, on_progress)
                        .await
                        .map_err(|e| format!("read literal for UID {uid}: {e}"))?;

                    // Read the closing ")\r\n" after the literal
                    let mut closing = String::new();
                    let _ = reader.read_line(&mut closing).await;

                    messages.push(RawFetchedMessage {
                        uid,
                        is_read,
                        is_starred,
                        is_draft,
                        internal_date,
                        body,
                    });
                }
            }
            Ok(Err(e)) => return Err(format!("FETCH read: {e}")),
            Err(_) => {
                return Err(format!(
                    "FETCH timeout — no response for {}s",
                    line_timeout.as_secs()
                ))
            }
        }
    }

    Ok(messages)
}

/// Extract UID from a FETCH response line like "* 1 FETCH (UID 123 FLAGS ...)"
fn extract_fetch_uid(line: &str) -> Option<u32> {
    // Look for "UID " followed by a number
    let uid_idx = line.find("UID ")?;
    let after_uid = &line[uid_idx + 4..];
    let end = after_uid.find(|c: char| !c.is_ascii_digit()).unwrap_or(after_uid.len());
    after_uid[..end].parse().ok()
}

/// Extract flags string from FETCH response like "FLAGS (\Seen \Flagged)"
fn extract_flags_from_fetch(line: &str) -> String {
    if let Some(flags_start) = line.find("FLAGS (") {
        let after = &line[flags_start + 7..];
        if let Some(end) = after.find(')') {
            return after[..end].to_string();
        }
    }
    String::new()
}

/// Extract INTERNALDATE from FETCH response.
/// Format: INTERNALDATE "16-Feb-2026 12:00:00 +0000"
/// Returns None if not present — mail-parser will use the Date header instead.
fn extract_internal_date(line: &str) -> Option<i64> {
    let idx = line.find("INTERNALDATE \"")?;
    let after = &line[idx + 14..];
    let end = after.find('"')?;
    let date_str = &after[..end];
    // Parse "DD-Mon-YYYY HH:MM:SS +ZZZZ" manually
    parse_imap_date(date_str)
}

/// Parse IMAP date format "16-Feb-2026 12:00:00 +0000" to Unix timestamp.
fn parse_imap_date(s: &str) -> Option<i64> {
    let parts: Vec<&str> = s.split_whitespace().collect();
    if parts.len() < 2 { return None; }

    // "16-Feb-2026"
    let date_parts: Vec<&str> = parts[0].split('-').collect();
    if date_parts.len() != 3 { return None; }

    let day: u32 = date_parts[0].parse().ok()?;
    let month = match date_parts[1].to_lowercase().as_str() {
        "jan" => 1u32, "feb" => 2, "mar" => 3, "apr" => 4,
        "may" => 5, "jun" => 6, "jul" => 7, "aug" => 8,
        "sep" => 9, "oct" => 10, "nov" => 11, "dec" => 12,
        _ => return None,
    };
    let year: i64 = date_parts[2].parse().ok()?;

    // "12:00:00"
    let time_parts: Vec<&str> = parts.get(1)?.split(':').collect();
    if time_parts.len() != 3 { return None; }
    let hour: i64 = time_parts[0].parse().ok()?;
    let minute: i64 = time_parts[1].parse().ok()?;
    let second: i64 = time_parts[2].parse().ok()?;

    // The server's word: out-of-range values would overflow below, and a huge
    // year would be counted one by one.
    if !(1970..=9999).contains(&year)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    // Timezone offset "+0000" (optional)
    let tz_offset_secs: i64 = if let Some(tz) = parts.get(2) {
        let sign = if tz.starts_with('-') { -1i64 } else { 1i64 };
        let tz_num = tz.trim_start_matches(['+', '-']);
        if tz_num.len() == 4 && tz_num.is_ascii() {
            let tz_h: i64 = tz_num[..2].parse().unwrap_or(0);
            let tz_m: i64 = tz_num[2..].parse().unwrap_or(0);
            sign * (tz_h * 3600 + tz_m * 60)
        } else { 0 }
    } else { 0 };

    // Convert to Unix timestamp (days since epoch)
    // Simplified: use a basic calendar calculation
    let mut days: i64 = 0;
    for y in 1970..year {
        days += if is_leap_year(y) { 366 } else { 365 };
    }
    let month_days = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    for m in 1..month {
        days += month_days[m as usize] as i64;
        if m == 2 && is_leap_year(year) { days += 1; }
    }
    days += day as i64 - 1;

    Some(days * 86400 + hour * 3600 + minute * 60 + second - tz_offset_secs)
}

fn is_leap_year(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

/// Format a Unix timestamp as `DD-Mon-YYYY` for the IMAP SINCE search criterion.
fn format_imap_date(unix_ts: i64) -> String {
    const MONTH_NAMES: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    // Compute days since Unix epoch
    let days = unix_ts / 86_400;
    // Compute year, month, day using a simple algorithm
    let mut y = 1970i64;
    let mut remaining = days;
    loop {
        let days_in_year = if is_leap_year(y) { 366 } else { 365 };
        if remaining < days_in_year { break; }
        remaining -= days_in_year;
        y += 1;
    }
    let month_days_in_year: [i64; 12] = [
        31, if is_leap_year(y) { 29 } else { 28 },
        31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
    ];
    let mut month = 0usize;
    for &d in &month_days_in_year {
        if remaining < d { break; }
        remaining -= d;
        month += 1;
    }
    let day = remaining + 1;
    format!("{}-{}-{}", day, MONTH_NAMES[month], y)
}

/// Extract literal size from a line ending with {1234}\r\n
fn extract_literal_size(line: &str) -> Option<usize> {
    let trimmed = line.trim_end();
    if !trimmed.ends_with('}') {
        return None;
    }
    let brace_start = trimmed.rfind('{')?;
    trimmed[brace_start + 1..trimmed.len() - 1].parse().ok()
}

// ---------- Internal helpers ----------

/// Establish TCP + TLS or plain stream for "tls" and "none" security modes.
async fn connect_stream(config: &ImapConfig) -> Result<ImapStream, String> {
    let addr = (&*config.host, config.port);

    match config.security.as_str() {
        "tls" => {
            let native_connector = build_tls_connector(config.accept_invalid_certs)?;
            let tls_connector = tokio_native_tls::TlsConnector::from(native_connector);
            let tcp = tokio::time::timeout(TCP_CONNECT_TIMEOUT, TcpStream::connect(addr))
                .await
                .map_err(|_| format!(
                    "TCP connect to {}:{} timed out after {}s — check your server settings or network connection",
                    config.host, config.port, TCP_CONNECT_TIMEOUT.as_secs()
                ))?
                .map_err(|e| format!("TCP connect to {}:{} failed: {e}", config.host, config.port))?;
            configure_tcp_socket(&tcp);
            let tls = tokio::time::timeout(TLS_HANDSHAKE_TIMEOUT, tls_connector.connect(&config.host, tcp))
                .await
                .map_err(|_| format!(
                    "TLS handshake with {} timed out after {}s — check your server settings or network connection",
                    config.host, TLS_HANDSHAKE_TIMEOUT.as_secs()
                ))?
                .map_err(|e| format!("TLS handshake with {} failed: {e}", config.host))?;
            Ok(ImapStream::Tls(tls))
        }
        "none" => {
            let tcp = tokio::time::timeout(TCP_CONNECT_TIMEOUT, TcpStream::connect(addr))
                .await
                .map_err(|_| format!(
                    "TCP connect to {}:{} timed out after {}s — check your server settings or network connection",
                    config.host, config.port, TCP_CONNECT_TIMEOUT.as_secs()
                ))?
                .map_err(|e| format!("TCP connect to {}:{} failed: {e}", config.host, config.port))?;
            configure_tcp_socket(&tcp);
            Ok(ImapStream::Plain(tcp))
        }
        other => Err(format!(
            "Unknown security mode: {other}. Use \"tls\", \"starttls\", or \"none\"."
        )),
    }
}

/// Handle STARTTLS connection: connect plain, upgrade to TLS, then authenticate.
///
/// STARTTLS is special because we must issue the STARTTLS command on the plain
/// connection, upgrade the underlying TCP stream to TLS, and then create a new
/// Client on the TLS stream for authentication.
async fn connect_starttls(config: &ImapConfig) -> Result<ImapSession, String> {
    let addr = (&*config.host, config.port);
    let mut tcp = tokio::time::timeout(TCP_CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| format!(
            "TCP connect to {}:{} timed out after {}s — check your server settings or network connection",
            config.host, config.port, TCP_CONNECT_TIMEOUT.as_secs()
        ))?
        .map_err(|e| format!("TCP connect to {}:{} failed: {e}", config.host, config.port))?;
    configure_tcp_socket(&tcp);

    // Read the server greeting
    let mut buf = vec![0u8; 4096];
    let n = tokio::time::timeout(IMAP_CMD_TIMEOUT, tcp.read(&mut buf))
        .await
        .map_err(|_| format!(
            "Reading server greeting timed out after {}s — check your server settings or network connection",
            IMAP_CMD_TIMEOUT.as_secs()
        ))?
        .map_err(|e| format!("Failed to read server greeting: {e}"))?;
    let greeting = String::from_utf8_lossy(&buf[..n]);
    if !greeting.contains("OK") {
        return Err(format!("Unexpected server greeting: {greeting}"));
    }

    // Send STARTTLS command
    tcp.write_all(b"a001 STARTTLS\r\n")
        .await
        .map_err(|e| format!("Failed to send STARTTLS: {e}"))?;

    // Read STARTTLS response
    let n = tokio::time::timeout(IMAP_CMD_TIMEOUT, tcp.read(&mut buf))
        .await
        .map_err(|_| format!(
            "STARTTLS response timed out after {}s — check your server settings or network connection",
            IMAP_CMD_TIMEOUT.as_secs()
        ))?
        .map_err(|e| format!("Failed to read STARTTLS response: {e}"))?;
    let response = String::from_utf8_lossy(&buf[..n]);
    if !response.contains("OK") {
        return Err(format!("STARTTLS rejected: {response}"));
    }

    // Upgrade to TLS
    let native_connector = build_tls_connector(config.accept_invalid_certs)?;
    let tls_connector = tokio_native_tls::TlsConnector::from(native_connector);
    let tls = tokio::time::timeout(TLS_HANDSHAKE_TIMEOUT, tls_connector.connect(&config.host, tcp))
        .await
        .map_err(|_| format!(
            "TLS upgrade after STARTTLS timed out after {}s — check your server settings or network connection",
            TLS_HANDSHAKE_TIMEOUT.as_secs()
        ))?
        .map_err(|e| format!("TLS upgrade after STARTTLS failed: {e}"))?;

    // Create a new IMAP client on the TLS stream and authenticate
    let client = Client::new(ImapStream::Tls(tls));
    tokio::time::timeout(AUTH_TIMEOUT, authenticate(client, config))
        .await
        .map_err(|_| format!(
            "IMAP authentication timed out after {}s — check your server settings or network connection",
            AUTH_TIMEOUT.as_secs()
        ))?
}

/// Authenticate with the IMAP server (LOGIN or XOAUTH2).
async fn authenticate(
    client: Client<ImapStream>,
    config: &ImapConfig,
) -> Result<ImapSession, String> {
    match config.auth_method.as_str() {
        "oauth2" => {
            let auth = XOAuth2::new(&config.username, &config.password);
            client
                .authenticate("XOAUTH2", auth)
                .await
                .map_err(|(e, _)| format!("XOAUTH2 authentication failed: {e}"))
        }
        _ => client
            .login(&config.username, &config.password)
            .await
            .map_err(|(e, _)| format!("Login failed: {e}")),
    }
}

/// Detect special-use attribute from IMAP folder attributes and name heuristics.
fn detect_special_use(name: &async_imap::types::Name) -> Option<String> {
    use async_imap::types::NameAttribute;

    // Check RFC 6154 attributes first
    for attr in name.attributes() {
        let special = match attr {
            NameAttribute::Sent => Some("\\Sent"),
            NameAttribute::Trash => Some("\\Trash"),
            NameAttribute::Drafts => Some("\\Drafts"),
            NameAttribute::Junk => Some("\\Junk"),
            NameAttribute::Archive => Some("\\Archive"),
            NameAttribute::All => Some("\\All"),
            NameAttribute::Flagged => Some("\\Flagged"),
            _ => None,
        };
        if let Some(s) = special {
            return Some(s.to_string());
        }
    }

    // Heuristic fallback based on common folder names
    let lower = name.name().to_lowercase();
    match lower.as_str() {
        "inbox" => Some("\\Inbox".to_string()),
        "sent" | "sent messages" | "sent items" | "[gmail]/sent mail" => {
            Some("\\Sent".to_string())
        }
        "trash" | "deleted" | "deleted items" | "deleted messages" | "bin" | "corbeille"
        | "unsolbox" | "[gmail]/trash" => {
            Some("\\Trash".to_string())
        }
        "drafts" | "draft" | "draftbox" | "brouillons" | "[gmail]/drafts" => Some("\\Drafts".to_string()),
        "junk" | "spam" | "junk e-mail" | "[gmail]/spam" => Some("\\Junk".to_string()),
        "archive" | "archives" | "[gmail]/all mail" => Some("\\Archive".to_string()),
        _ => None,
    }
}

/// Normalize an RFC Message-ID for use as a dedup key.
///
/// Strips surrounding angle brackets and whitespace. `mail-parser` usually
/// returns the id without brackets, but malformed/folded headers (common from
/// DavMail/Exchange, which stores a sent message as two copies with slightly
/// different raw headers) can leave a stray leading `<` or trailing `>`. Without
/// this, `…@host` and `…@host>` are treated as different messages and the
/// same-message dedup (Filter 2 in commands.rs) fails to collapse the copies.
fn normalize_message_id(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_string()
}

/// Parse a raw email message into our ImapMessage struct.
///
/// `internal_date`: optional INTERNALDATE timestamp from the IMAP server,
/// used as fallback when the Date header cannot be parsed.
#[allow(clippy::too_many_arguments)]
fn parse_message(
    parser: &MessageParser,
    raw: &[u8],
    uid: u32,
    folder: &str,
    raw_size: u32,
    is_read: bool,
    is_starred: bool,
    is_draft: bool,
    internal_date: Option<i64>,
    trust: &AuthTrust,
) -> Result<ImapMessage, String> {
    let message = super::mail::parse(parser, raw).ok_or("Failed to parse MIME message")?;

    let message_id = message
        .message_id()
        .map(normalize_message_id)
        .filter(|s| !s.is_empty());
    let subject = message.subject().map(fix_mojibake);
    let date = message
        .date()
        .map(|d| d.to_timestamp() * 1000)
        .filter(|&ts| ts > 0)
        .or_else(|| internal_date.map(|ts| ts * 1000).filter(|&ts| ts > 0))
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        });

    // In-Reply-To
    let in_reply_to = match message.in_reply_to() {
        mail_parser::HeaderValue::Text(t) => Some(t.to_string()),
        mail_parser::HeaderValue::TextList(list) => list.first().map(|s| s.to_string()),
        _ => None,
    };

    // References (space-separated message IDs)
    let references = match message.references() {
        mail_parser::HeaderValue::Text(t) => Some(t.to_string()),
        mail_parser::HeaderValue::TextList(list) => {
            if list.is_empty() {
                None
            } else {
                Some(list.iter().map(|s| s.as_ref()).collect::<Vec<_>>().join(" "))
            }
        }
        _ => None,
    };

    // Addresses
    let (from_address, from_name) = extract_first_address(message.from());
    let to_addresses = format_address_list(message.to());
    let cc_addresses = format_address_list(message.cc());
    let bcc_addresses = format_address_list(message.bcc());
    let reply_to = format_address_list(message.reply_to());

    // Body
    let body_text = message.body_text(0).map(|s| s.to_string());
    let body_html = message.body_html(0).map(|s| s.to_string());

    // Generate snippet from text body (truncate at char boundary)
    let snippet = body_text.as_ref().map(|text| {
        let cleaned: String = text
            .chars()
            .map(|c| if c.is_whitespace() { ' ' } else { c })
            .collect();
        let trimmed = cleaned.trim();
        if trimmed.chars().count() > 200 {
            let end: String = trimmed.chars().take(200).collect();
            format!("{end}...")
        } else {
            trimmed.to_string()
        }
    });

    // List-Unsubscribe headers.
    // Read from the raw source, NOT through extract_header_text: mail-parser
    // classifies List-Unsubscribe as an *address* header, so its value never
    // arrives as Text/TextList (see extract_raw_header).
    let list_unsubscribe = extract_raw_header(raw, &message, "List-Unsubscribe");
    let list_unsubscribe_post = extract_raw_header(raw, &message, "List-Unsubscribe-Post");

    // Authentication-Results: only the line our own server wrote (see auth_results.rs).
    let auth_results = super::auth_results::trusted_results(raw, &message, trust);

    // Build a map from mail-parser part index → IMAP MIME section path.
    // IMAP numbers children of multipart containers starting at 1 (e.g. "1", "2", "1.2.3").
    // mail-parser stores all parts flat in a Vec, with Multipart variants holding child indices.
    let section_map = build_imap_section_map(&message);

    log::debug!(
        "IMAP parse UID {uid}: {} parts, {} attachment indices {:?}",
        message.parts.len(),
        message.attachments.len(),
        message.attachments,
    );

    // Collect attachment indices from mail-parser's built-in list first.
    // Then do a fallback scan of ALL leaf parts in the section_map: any leaf
    // that is not text/plain or text/html (the body parts) and not already in
    // the attachment set counts as an attachment.  This catches cases where
    // mail-parser's heuristic misses a part—most commonly a PDF nested inside
    // a multipart/mixed that has an additional multipart/related child.
    let mut att_indices: Vec<usize> = message.attachments.clone();
    {
        // Body-part types to skip in the fallback (they are never attachments).
        let body_types = ["text/plain", "text/html"];
        let known: std::collections::HashSet<usize> = att_indices.iter().copied().collect();
        for &part_idx in section_map.keys() {
            if known.contains(&part_idx) {
                continue;
            }
            let Some(part) = message.parts.get(part_idx) else { continue };
            let mime = part
                .content_type()
                .map(|ct| {
                    format!(
                        "{}/{}",
                        ct.ctype(),
                        ct.subtype().unwrap_or("octet-stream")
                    )
                })
                .unwrap_or_else(|| "application/octet-stream".to_string());
            if body_types.contains(&mime.as_str()) {
                continue;
            }
            log::debug!(
                "IMAP UID {uid}: fallback attachment found at part index {part_idx} mime={mime}",
            );
            att_indices.push(part_idx);
        }
    }

    // Attachments
    let attachments: Vec<ImapAttachment> = att_indices
        .iter()
        .filter_map(|&part_idx| {
            let att = message.parts.get(part_idx)?;
            let section = match section_map.get(&part_idx) {
                Some(s) => s.clone(),
                None => {
                    log::warn!(
                        "IMAP UID {uid}: attachment at part index {part_idx} not found in section map (map has {} entries)",
                        section_map.len(),
                    );
                    return None;
                }
            };

            let mime_type = att
                .content_type()
                .map(|ct| {
                    let ctype = ct.ctype();
                    let subtype = ct.subtype().unwrap_or("octet-stream");
                    format!("{ctype}/{subtype}")
                })
                .unwrap_or_else(|| "application/octet-stream".to_string());

            Some(ImapAttachment {
                part_id: section,
                filename: att
                    .attachment_name()
                    .unwrap_or("attachment")
                    .to_string(),
                mime_type,
                size: att.len() as u32,
                content_id: att.content_id().map(|s| s.to_string()),
                is_inline: att.content_disposition().is_some_and(|cd| cd.is_inline()),
            })
        })
        .collect();

    Ok(ImapMessage {
        uid,
        folder: folder.to_string(),
        message_id,
        in_reply_to,
        references,
        from_address,
        from_name,
        to_addresses,
        cc_addresses,
        bcc_addresses,
        reply_to,
        subject,
        date,
        is_read,
        is_starred,
        is_draft,
        body_html,
        body_text,
        snippet,
        raw_size,
        list_unsubscribe,
        list_unsubscribe_post,
        auth_results,
        attachments,
    })
}

/// Build a mapping from mail-parser part index → IMAP MIME section path string.
///
/// IMAP section numbering: children of a multipart container are numbered 1, 2, 3, ...
/// Nested multipart children get dot-separated paths (e.g., "1.2" for the 2nd child of the 1st child).
/// For non-multipart messages, the single body is section "1".
fn build_imap_section_map(message: &mail_parser::Message) -> std::collections::HashMap<usize, String> {
    use mail_parser::PartType;

    /// Nesting is the sender's choice; a loop (not recursion) and a limit keep
    /// it from overflowing the stack. Real mail stays in single digits.
    const MAX_DEPTH: usize = 64;

    let mut map = std::collections::HashMap::new();
    // (part, its section path, depth); the root has no path of its own.
    let mut pending = vec![(0usize, String::new(), 0usize)];
    while let Some((part_idx, prefix, depth)) = pending.pop() {
        let Some(part) = message.parts.get(part_idx) else { continue };
        if let PartType::Multipart(children) = &part.body {
            if depth == MAX_DEPTH {
                continue;
            }
            for (i, &child_idx) in children.iter().enumerate() {
                let section = if prefix.is_empty() {
                    format!("{}", i + 1)
                } else {
                    format!("{}.{}", prefix, i + 1)
                };
                pending.push((child_idx, section, depth + 1));
            }
        } else {
            // Leaf part. A non-multipart message's body is section "1".
            map.insert(part_idx, if prefix.is_empty() { "1".to_string() } else { prefix });
        }
    }

    map
}

/// Extract a text value from a HeaderValue, if present.
/// Recover a header's raw, unfolded text straight from the message source.
///
/// `mail-parser` routes `List-Unsubscribe` through its *address* parser
/// (`parsers/header.rs` → `parse_address`), so the value never arrives as
/// `HeaderValue::Text`/`TextList` and `extract_header_text` returned `None` for
/// every message — every IMAP row was stored with a NULL `list_unsubscribe`,
/// which silently disabled the entire unsubscribe UI (action bar button,
/// message banner, `u` shortcut, Settings → People → Subscriptions) on all
/// non-Gmail accounts. Slicing the source preserves the exact
/// `<https://…>, <mailto:…>` form `parseUnsubscribeHeaders` expects, including
/// punctuation an address parser would mangle.
fn extract_raw_header(
    raw: &[u8],
    message: &mail_parser::Message,
    name: &str,
) -> Option<String> {
    let header = message
        .headers()
        .iter()
        .find(|h| h.name().eq_ignore_ascii_case(name))?;
    raw_header_value(raw, header)
}

/// One header's value as sent, unfolded; None when empty.
pub(super) fn raw_header_value(raw: &[u8], header: &mail_parser::Header) -> Option<String> {
    let bytes = raw.get(header.offset_start()..header.offset_end())?;
    // Unfold: RFC 5322 continuation lines begin with whitespace.
    let unfolded = String::from_utf8_lossy(bytes)
        .split(['\r', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = unfolded.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg(test)]
fn extract_header_text(hv: Option<&mail_parser::HeaderValue>) -> Option<String> {
    match hv {
        Some(mail_parser::HeaderValue::Text(t)) => Some(t.to_string()),
        Some(mail_parser::HeaderValue::TextList(list)) => {
            Some(list.iter().map(|s| s.as_ref()).collect::<Vec<_>>().join(", "))
        }
        _ => None,
    }
}

/// Map a Unicode char to its Windows-1252 byte value, if any.
/// Covers the standard Latin-1 range (U+0000–U+00FF) plus the 27 Windows-1252
/// code points that differ from Latin-1 (U+0080–U+009F block).
fn win1252_byte(c: char) -> Option<u8> {
    let cp = c as u32;
    if cp <= 0xFF {
        return Some(cp as u8);
    }
    match c {
        '\u{20AC}' => Some(0x80),
        '\u{201A}' => Some(0x82),
        '\u{0192}' => Some(0x83),
        '\u{201E}' => Some(0x84),
        '\u{2026}' => Some(0x85),
        '\u{2020}' => Some(0x86),
        '\u{2021}' => Some(0x87),
        '\u{02C6}' => Some(0x88),
        '\u{2030}' => Some(0x89),
        '\u{0160}' => Some(0x8A),
        '\u{2039}' => Some(0x8B),
        '\u{0152}' => Some(0x8C),
        '\u{017D}' => Some(0x8E),
        '\u{2018}' => Some(0x91),
        '\u{2019}' => Some(0x92),
        '\u{201C}' => Some(0x93),
        '\u{201D}' => Some(0x94),
        '\u{2022}' => Some(0x95),
        '\u{2013}' => Some(0x96),
        '\u{2014}' => Some(0x97),
        '\u{02DC}' => Some(0x98),
        '\u{2122}' => Some(0x99),
        '\u{0161}' => Some(0x9A),
        '\u{203A}' => Some(0x9B),
        '\u{0153}' => Some(0x9C),
        '\u{017E}' => Some(0x9E),
        '\u{0178}' => Some(0x9F),
        _ => None,
    }
}

/// Fix Windows-1252 mojibake in email header strings (subject, sender name, etc.).
///
/// Some mail clients send UTF-8 bytes labeled as Latin-1/Windows-1252, or mail
/// servers re-encode headers incorrectly. This can happen once (producing e.g.
/// "dÃ©lai") or twice ("dÃƒÂ©lai") for a word like "délai". This function
/// detects and reverses those reinterpretations by attempting to treat each
/// Unicode code point as a Windows-1252 byte and checking whether the resulting
/// byte slice is valid UTF-8. The fix is applied recursively until no further
/// correction is possible, capped at 3 iterations to avoid pathological input.
fn fix_mojibake(s: &str) -> String {
    let mut current = s.to_string();
    for _ in 0..3 {
        let bytes: Option<Vec<u8>> = current.chars().map(win1252_byte).collect();
        match bytes {
            Some(b) if b.iter().any(|&x| x > 0x7F) => {
                if let Ok(fixed) = std::str::from_utf8(&b) {
                    if fixed != current {
                        current = fixed.to_string();
                        continue;
                    }
                }
            }
            _ => {}
        }
        break;
    }
    current
}

/// Parse a forwarded-as-attachment message (.eml) for the Quick Look preview.
///
/// The inner message's attachments are written to `parts_dir` (inline images
/// included, so `cid:` references resolve to files the webview can load).
/// Files already on disk with the right size are kept, so re-opening the
/// preview costs only the parse.
pub fn parse_eml_preview(raw: &[u8], parts_dir: &std::path::Path) -> Result<EmlPreview, String> {
    let message = super::mail::parse(&MessageParser::default(), raw)
        .ok_or("Failed to parse MIME message")?;

    let (from_address, from_name) = extract_first_address(message.from());
    let date = message
        .date()
        .map(|d| d.to_timestamp() * 1000)
        .filter(|&ts| ts > 0);

    let mut parts = Vec::new();
    if !message.attachments.is_empty() {
        std::fs::create_dir_all(parts_dir).map_err(|e| e.to_string())?;
    }
    for (i, &part_idx) in message.attachments.iter().enumerate() {
        let Some(part) = message.parts.get(part_idx) else { continue };
        let mime_type = part
            .content_type()
            .map(|ct| format!("{}/{}", ct.ctype(), ct.subtype().unwrap_or("octet-stream")))
            .unwrap_or_else(|| "application/octet-stream".to_string());
        // A nested forwarded message rarely carries a filename (Outlook sends
        // none) — name it after its subject so it reads like a mail, not "attachment".
        let filename = match (part.attachment_name(), part.message()) {
            (Some(name), _) => name.to_string(),
            (None, Some(inner)) => format!(
                "{}.eml",
                inner.subject().map(fix_mojibake).unwrap_or_else(|| "message".to_string())
            ),
            (None, None) => "attachment".to_string(),
        };
        let safe: String = filename
            .chars()
            .map(|c| if c.is_alphanumeric() || " ._-()".contains(c) { c } else { '_' })
            .take(120)
            .collect();
        let path = parts_dir.join(format!("{i}-{}", safe.trim()));
        let contents = part.contents();
        let up_to_date = std::fs::metadata(&path).is_ok_and(|m| m.len() == contents.len() as u64);
        if !up_to_date {
            std::fs::write(&path, contents).map_err(|e| e.to_string())?;
        }
        parts.push(EmlPart {
            filename,
            mime_type,
            size: contents.len() as u32,
            content_id: part.content_id().map(|s| s.to_string()),
            is_inline: part.content_disposition().is_some_and(|cd| cd.is_inline()),
            path: path.to_string_lossy().into_owned(),
        });
    }

    Ok(EmlPreview {
        subject: message.subject().map(fix_mojibake),
        from_address,
        from_name,
        to_addresses: format_address_list(message.to()),
        cc_addresses: format_address_list(message.cc()),
        date,
        body_html: message.body_html(0).map(|s| s.to_string()),
        body_text: message.body_text(0).map(|s| s.to_string()),
        parts,
    })
}

/// Extract the first address (email, display name) from an Address field.
fn extract_first_address(
    addr: Option<&mail_parser::Address>,
) -> (Option<String>, Option<String>) {
    let addr = match addr {
        Some(a) => a,
        None => return (None, None),
    };

    if let Some(first) = addr.first() {
        let email = first.address.as_ref().map(|s| s.to_string());
        let name = first.name.as_ref().map(|s| fix_mojibake(s));
        (email, name)
    } else {
        (None, None)
    }
}

/// Format an address list as a comma-separated string of "Name <email>" or "email".
fn format_address_list(addr: Option<&mail_parser::Address>) -> Option<String> {
    let addr = addr?;

    let parts: Vec<String> = addr
        .iter()
        .map(|a| {
            let email = a.address.as_deref().unwrap_or("");
            match a.name.as_deref() {
                Some(name) if !name.is_empty() => format!("{} <{email}>", fix_mojibake(name)),
                _ => email.to_string(),
            }
        })
        .collect();

    if parts.is_empty() {
        None
    } else {
        Some(parts.join(", "))
    }
}

#[cfg(test)]
#[path = "fuzz_tests.rs"]
mod fuzz_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eml_preview_decodes_headers_and_extracts_parts() {
        let raw = b"From: Diego <d@example.com>\r\n\
To: Ben <b@example.com>\r\n\
Subject: =?utf-8?B?STogUkU6IHLDqXVuaW9uIFRNRS9TdWV6?=\r\n\
Date: Wed, 23 Sep 2026 13:43:26 +0000\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"b1\"\r\n\
\r\n\
--b1\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<p>Ciao <img src=\"cid:logo@x\"></p>\r\n\
--b1\r\n\
Content-Type: image/png\r\n\
Content-ID: <logo@x>\r\n\
Content-Disposition: inline; filename=\"logo.png\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
iVBORw0KGgo=\r\n\
--b1\r\n\
Content-Type: message/rfc822\r\n\
Content-Disposition: attachment\r\n\
\r\n\
From: x@example.com\r\n\
Subject: Inner/one\r\n\
\r\n\
body\r\n\
--b1--\r\n";
        let dir = std::env::temp_dir().join(format!("melo-eml-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let p = parse_eml_preview(raw, &dir).unwrap();
        assert_eq!(p.subject.as_deref(), Some("I: RE: réunion TME/Suez"));
        assert_eq!(p.from_address.as_deref(), Some("d@example.com"));
        assert!(p.body_html.unwrap().contains("cid:logo@x"));
        assert_eq!(p.parts.len(), 2);

        let logo = &p.parts[0];
        assert_eq!(logo.content_id.as_deref(), Some("logo@x"));
        assert!(logo.is_inline);
        assert_eq!(std::fs::read(&logo.path).unwrap(), b"\x89PNG\r\n\x1a\n");

        // Unnamed nested message → named after its subject, path stays inside dir.
        let inner = &p.parts[1];
        assert_eq!(inner.filename, "Inner/one.eml");
        assert!(inner.path.ends_with("1-Inner_one.eml"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_unsubscribe_survives_the_address_parser() {
        // mail-parser routes List-Unsubscribe through parse_address, so the value
        // never arrives as Text/TextList — reading it via extract_header_text
        // yielded None for every message and disabled the unsubscribe UI.
        let raw = b"From: News <news@example.com>\r\n\
Subject: Weekly\r\n\
List-Unsubscribe: <https://example.com/u?id=a,b&t=1>,\r\n <mailto:stop@example.com?subject=unsub>\r\n\
List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\
\r\nbody\r\n";
        let parser = MessageParser::default();
        let message = parser.parse(raw.as_slice()).unwrap();

        assert_eq!(
            extract_header_text(message.header(mail_parser::HeaderName::ListUnsubscribe)),
            None,
            "regression guard: the old path still returns nothing"
        );

        let unsub = extract_raw_header(raw.as_slice(), &message, "List-Unsubscribe").unwrap();
        // Folded line joined, and the comma inside the URL query preserved.
        assert_eq!(
            unsub,
            "<https://example.com/u?id=a,b&t=1>, <mailto:stop@example.com?subject=unsub>"
        );
        assert_eq!(
            extract_raw_header(raw.as_slice(), &message, "List-Unsubscribe-Post").unwrap(),
            "List-Unsubscribe=One-Click"
        );
        // Absent header stays absent.
        assert_eq!(extract_raw_header(raw.as_slice(), &message, "List-Id"), None);
    }

    #[test]
    fn parse_list_header_block_unfolds_and_ignores_others() {
        let block = b"List-Unsubscribe: <https://x.test/u>,\r\n\t<mailto:s@x.test>\r\n\
List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\n";
        let (unsub, post) = parse_list_header_block(block.as_slice());
        assert_eq!(
            unsub.unwrap(),
            "<https://x.test/u>, <mailto:s@x.test>"
        );
        assert_eq!(post.unwrap(), "List-Unsubscribe=One-Click");

        // Server that returns the field with an empty value → treated as absent.
        let (unsub, post) = parse_list_header_block(b"List-Unsubscribe: \r\n\r\n".as_slice());
        assert_eq!(unsub, None);
        assert_eq!(post, None);
    }

    #[test]
    fn normalize_message_id_strips_brackets_and_whitespace() {
        // Well-formed id already returned bare by mail-parser stays untouched.
        assert_eq!(
            normalize_message_id("abc@host.com"),
            "abc@host.com"
        );
        // Malformed/folded headers (DavMail/Exchange second copy) leave stray brackets.
        assert_eq!(
            normalize_message_id("abc@host.com>"),
            "abc@host.com"
        );
        assert_eq!(
            normalize_message_id("<abc@host.com>"),
            "abc@host.com"
        );
        assert_eq!(
            normalize_message_id("  <abc@host.com>  "),
            "abc@host.com"
        );
        // Both copies of the same sent message must normalize to the SAME key so
        // Filter 2 dedup collapses them.
        assert_eq!(
            normalize_message_id("1783590354061.bz4x936f@termomeccanica.com"),
            normalize_message_id("1783590354061.bz4x936f@termomeccanica.com>")
        );
    }

    // ---------- Single-flight whole-message fetch ----------

    /// Minimal IMAP server that answers LOGIN/SELECT and serves one message
    /// literal per connection, counting how many connections it was given.
    ///
    /// The point of the guard is that a second caller for the same UID does NOT
    /// open a second connection, so the connection count IS the assertion.
    async fn spawn_fake_imap(
        body: &'static [u8],
        fetch_delay: Duration,
    ) -> (u16, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::AsyncBufReadExt as _;
        use tokio::io::AsyncWriteExt as _;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let conns = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = std::sync::Arc::clone(&conns);

        tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = listener.accept().await else { return };
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut reader = tokio::io::BufReader::new(sock);
                    let _ = reader.get_mut().write_all(b"* OK fake ready\r\n").await;
                    for tag in ["a1", "a2"] {
                        let mut line = String::new();
                        if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                            return;
                        }
                        let _ = reader
                            .get_mut()
                            .write_all(format!("{tag} OK done\r\n").as_bytes())
                            .await;
                    }
                    let mut fetch = String::new();
                    if reader.read_line(&mut fetch).await.unwrap_or(0) == 0 {
                        return;
                    }
                    tokio::time::sleep(fetch_delay).await;
                    let header = format!(
                        "* 1 FETCH (UID 42 FLAGS (\\Seen) BODY[] {{{}}}\r\n",
                        body.len()
                    );
                    let _ = reader.get_mut().write_all(header.as_bytes()).await;
                    let _ = reader.get_mut().write_all(body).await;
                    let _ = reader.get_mut().write_all(b")\r\na3 OK FETCH done\r\n").await;
                });
            }
        });

        (port, conns)
    }

    fn fake_config(port: u16) -> ImapConfig {
        ImapConfig {
            host: "127.0.0.1".to_string(),
            port,
            security: "none".to_string(),
            username: "user".to_string(),
            password: "pw".to_string(),
            auth_method: "password".to_string(),
            accept_invalid_certs: false,
            account_email: None,
        }
    }

    const FAKE_BODY: &[u8] = b"Subject: hi\r\n\r\nbody bytes\r\n";

    /// In-flight entries belonging to one fake server. The registry is a process
    /// global shared by every test in this binary, so assert per port, never on
    /// global emptiness.
    fn inflight_entries_for_port(port: u16) -> usize {
        let prefix = format!("127.0.0.1:{port}\u{1}");
        inflight_raw_messages()
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.starts_with(&prefix))
            .count()
    }

    #[tokio::test]
    async fn concurrent_fetches_of_one_uid_share_a_single_connection() {
        let (port, conns) = spawn_fake_imap(FAKE_BODY, Duration::from_millis(300)).await;
        let config = fake_config(port);

        // Second caller starts while the first is still waiting on the FETCH.
        let mut no_progress = None;
        let (a, b) = tokio::join!(
            fetch_whole_message_shared(&config, "INBOX", 42, &mut no_progress),
            async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                fetch_whole_message_shared(&config, "INBOX", 42, &mut None).await
            }
        );

        assert_eq!(a.unwrap().as_slice(), FAKE_BODY);
        assert_eq!(b.unwrap().as_slice(), FAKE_BODY);
        assert_eq!(
            conns.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "the joined fetch must not open a second connection"
        );
    }

    #[tokio::test]
    async fn follower_sees_the_leaders_byte_progress() {
        let (port, _conns) = spawn_fake_imap(FAKE_BODY, Duration::from_millis(300)).await;
        let config = fake_config(port);

        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(u64, u64)>::new()));
        let recorder = std::sync::Arc::clone(&seen);

        let mut no_progress = None;
        let (a, b) = tokio::join!(
            fetch_whole_message_shared(&config, "INBOX", 42, &mut no_progress),
            async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let mut cb = move |downloaded: u64, total: u64| {
                    recorder.lock().unwrap().push((downloaded, total));
                };
                let mut on_progress: Option<&mut (dyn FnMut(u64, u64) + Send)> = Some(&mut cb);
                fetch_whole_message_shared(&config, "INBOX", 42, &mut on_progress).await
            }
        );
        a.unwrap();
        b.unwrap();

        // A follower used to sit at 0% for the whole transfer; it now mirrors the
        // one real download.
        let progress = seen.lock().unwrap().clone();
        assert!(
            progress.contains(&(FAKE_BODY.len() as u64, FAKE_BODY.len() as u64)),
            "follower never saw completed progress: {progress:?}"
        );
    }

    #[tokio::test]
    async fn different_uids_are_not_shared() {
        let (port, conns) = spawn_fake_imap(FAKE_BODY, Duration::from_millis(300)).await;
        let config = fake_config(port);

        let mut no_progress_a = None;
        let mut no_progress_b = None;
        let (a, b) = tokio::join!(
            fetch_whole_message_shared(&config, "INBOX", 42, &mut no_progress_a),
            fetch_whole_message_shared(&config, "INBOX", 43, &mut no_progress_b)
        );
        a.unwrap();
        b.unwrap();
        assert_eq!(conns.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn registry_is_empty_after_a_fetch_settles() {
        let (port, _conns) = spawn_fake_imap(FAKE_BODY, Duration::from_millis(0)).await;
        let config = fake_config(port);

        let mut no_progress = None;
        fetch_whole_message_shared(&config, "INBOX", 42, &mut no_progress)
            .await
            .unwrap();
        assert_eq!(
            inflight_entries_for_port(port),
            0,
            "a settled fetch must leave no entry behind — a stale one would make \
             every later caller wait on a leader that no longer exists"
        );
    }

    #[tokio::test]
    async fn a_cancelled_leader_does_not_strand_the_follower() {
        // Leader is dropped mid-FETCH; the follower must complete on its own.
        let (port, conns) = spawn_fake_imap(FAKE_BODY, Duration::from_millis(600)).await;
        let config = fake_config(port);

        let leader = tokio::spawn({
            let config = config.clone();
            async move {
                let mut no_progress = None;
                fetch_whole_message_shared(&config, "INBOX", 42, &mut no_progress).await
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await; // leader registers

        let follower = tokio::spawn({
            let config = config.clone();
            async move {
                let mut no_progress = None;
                fetch_whole_message_shared(&config, "INBOX", 42, &mut no_progress).await
            }
        });
        tokio::time::sleep(Duration::from_millis(50)).await; // follower joins

        leader.abort();
        let _ = leader.await;

        let body = follower.await.unwrap().unwrap();
        assert_eq!(body.as_slice(), FAKE_BODY);
        assert_eq!(
            conns.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "the follower must run its own fetch once the leader is gone"
        );
        assert_eq!(inflight_entries_for_port(port), 0);
    }
}
