#[cfg(any(target_os = "macos", target_os = "linux"))]
extern crate tikv_jemalloc_sys;

use tauri::Manager;

use std::sync::Arc;

use crate::imap::client as imap_client;
use crate::imap::idle::ImapIdleRegistry;
use crate::imap::pool::ImapSessionPool;
use crate::imap::types::{
    AttachmentDownloadRequest, AttachmentDownloadResult, BodyCache, BodyEntry, CidImageRequest,
    CidImageResult, DeltaCheckRequest, DeltaCheckResult, EmlPreview, GmailAttachment, GmailMessage,
    GmailStoredHeader, ImapConfig, ImapFetchResult, ImapFetchResultMeta, ImapFolder,
    ImapFolderSearchResult, ImapFolderStatus, ImapFolderSyncResult, ImapListHeaders, ImapMessage,
    ImapMessageMeta,
    ImapSyncHeader, ImapThreadUpdate, SyncSemaphore,
};
use crate::smtp::client as smtp_client;
use crate::smtp::types::{SmtpConfig, SmtpSendResult};

// ---------- IMAP commands ----------

#[tauri::command]
pub async fn imap_test_connection(config: ImapConfig) -> Result<String, String> {
    imap_client::test_connection(&config).await
}

#[tauri::command]
pub async fn imap_list_folders(config: ImapConfig) -> Result<Vec<ImapFolder>, String> {
    let mut session = imap_client::connect(&config).await?;
    let folders = imap_client::list_folders(&mut session).await?;
    let _ = session.logout().await;
    Ok(folders)
}

#[tauri::command]
pub async fn imap_create_folder(config: ImapConfig, folder_path: String) -> Result<(), String> {
    let mut session = imap_client::connect(&config).await?;
    let result = imap_client::create_folder(&mut session, &folder_path).await;
    let _ = session.logout().await;
    result
}

#[tauri::command]
pub async fn imap_rename_folder(
    config: ImapConfig,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let mut session = imap_client::connect(&config).await?;
    let result = imap_client::rename_folder(&mut session, &old_path, &new_path).await;
    let _ = session.logout().await;
    result
}

#[tauri::command]
pub async fn imap_delete_folder(config: ImapConfig, folder_path: String) -> Result<(), String> {
    let mut session = imap_client::connect(&config).await?;
    let result = imap_client::delete_folder(&mut session, &folder_path).await;
    let _ = session.logout().await;
    result
}

#[tauri::command]
pub async fn imap_fetch_messages(
    pool: tauri::State<'_, ImapSessionPool>,
    sync_semaphore: tauri::State<'_, SyncSemaphore>,
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
) -> Result<ImapFetchResult, String> {
    if uids.is_empty() {
        return Err("No UIDs provided".to_string());
    }
    log::debug!("[imap_fetch_messages: folder={folder} uids={}", uids.len());

    let _permit = sync_semaphore.semaphore.acquire().await
        .map_err(|e| format!("semaphore acquire: {e}"))?;

    let uid_set: String = uids
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(",");

    if pool.needs_raw_fetch(&config).await {
        log::debug!("[imap_fetch_messages] server already confirmed raw-fetch-only, skipping async-imap attempt for folder {folder}");
        return imap_client::raw_fetch_messages(&config, &folder, &uid_set).await;
    }

    let (mut session, key) = pool.acquire(&config).await?;
    let result = imap_client::fetch_messages(&mut session, &folder, &uid_set, &crate::imap::auth_results::AuthTrust::from_config(&config)).await;

    match result {
        Ok(r) => {
            pool.release(key, session).await;
            Ok(r)
        }
        Err(e) if e.starts_with("ASYNC_IMAP_EMPTY:") => {
            // async-imap failed, fallback to raw TCP (doesn't use pool)
            log::info!("Falling back to raw TCP fetch for folder {folder}");
            pool.mark_raw_fetch_only(&config).await;
            imap_client::raw_fetch_messages(&config, &folder, &uid_set).await
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn imap_fetch_new_uids(
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    folder: String,
    since_uid: u32,
) -> Result<Vec<u32>, String> {
    // Pooled: reuse a live session instead of a fresh TCP+TLS+LOGIN per call.
    // One LOGIN per folder per sync cycle is what trips strict servers' connection
    // limits ("Connection reset by peer" on login). Sequential sync calls now share
    // a single pooled connection instead of opening dozens.
    let (mut session, key) = pool.acquire(&config).await?;
    match imap_client::fetch_new_uids(&mut session, &folder, since_uid).await {
        Ok(uids) => {
            pool.release(key, session).await;
            Ok(uids)
        }
        Err(e) => Err(e), // session dropped here → connection closed
    }
}

#[tauri::command]
pub async fn imap_search_all_uids(
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    folder: String,
) -> Result<Vec<u32>, String> {
    let (mut session, key) = pool.acquire(&config).await?;
    match imap_client::search_all_uids(&mut session, &folder).await {
        Ok(uids) => {
            pool.release(key, session).await;
            Ok(uids)
        }
        Err(e) => Err(e),
    }
}

/// Look up a message by its RFC Message-ID inside one folder (send-retry guard).
#[tauri::command]
pub async fn imap_search_message_id(
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    folder: String,
    message_id: String,
) -> Result<Vec<u32>, String> {
    let (mut session, key) = pool.acquire(&config).await?;
    match imap_client::search_message_id(&mut session, &folder, &message_id).await {
        Ok(uids) => {
            pool.release(key, session).await;
            Ok(uids)
        }
        Err(e) => Err(e),
    }
}

/// Authoritative folder enumeration over a fresh raw connection. Unlike the
/// pooled `imap_search_all_uids`, this is reliable on DavMail/Exchange whose
/// pooled async-imap UID SEARCH can silently return a truncated set. Used by the
/// self-healing reconcile so no message can be permanently hidden.
#[tauri::command]
pub async fn imap_raw_search_uids(
    config: ImapConfig,
    folder: String,
) -> Result<Vec<u32>, String> {
    imap_client::raw_search_uids(&config, &folder).await
}

#[tauri::command]
pub async fn imap_check_seen_uids(
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
) -> Result<Vec<u32>, String> {
    let (mut session, key) = pool.acquire(&config).await?;
    match imap_client::check_seen_uids(&mut session, &folder, &uids).await {
        Ok(seen) => {
            pool.release(key, session).await;
            Ok(seen)
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn imap_fetch_message_body(
    sync_semaphore: tauri::State<'_, SyncSemaphore>,
    config: ImapConfig,
    folder: String,
    uid: u32,
) -> Result<ImapMessage, String> {
    log::debug!("[imap_fetch_message_body: folder={folder} uid={uid}");
    let _permit = sync_semaphore.semaphore.acquire().await
        .map_err(|e| format!("semaphore acquire: {e}"))?;

    let mut session = imap_client::connect(&config).await?;
    let message = imap_client::fetch_message_body(&mut session, &folder, uid, &crate::imap::auth_results::AuthTrust::from_config(&config)).await?;
    let _ = session.logout().await;
    Ok(message)
}

#[tauri::command]
pub async fn imap_fetch_raw_message(
    config: ImapConfig,
    folder: String,
    uid: u32,
) -> Result<String, String> {
    let mut session = imap_client::connect(&config).await?;
    let raw = imap_client::fetch_raw_message(&mut session, &folder, uid).await?;
    let _ = session.logout().await;
    Ok(raw)
}

/// Raw RFC822 source of one message, base64url-encoded, fetched over raw TCP.
///
/// Preferred over `imap_fetch_raw_message` for the cross-account move: it never
/// goes through the async-imap response parser (which loops and exhausts RAM on
/// DavMail) and the bytes stay intact instead of being lossily decoded to UTF-8.
#[tauri::command]
pub async fn imap_fetch_raw_message_base64(
    config: ImapConfig,
    folder: String,
    uid: u32,
) -> Result<String, String> {
    imap_client::raw_fetch_message_base64(&config, &folder, uid).await
}

/// Parse a cached `message/rfc822` attachment for the in-app preview. Only
/// files inside `attachment_cache` are accepted; the inner message's parts
/// are extracted to `<file>.parts/` beside it (same asset/open-path scope).
#[tauri::command]
pub async fn parse_eml_file(app: tauri::AppHandle, path: String) -> Result<EmlPreview, String> {
    let cache_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("attachment_cache")
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let file = std::path::PathBuf::from(&path)
        .canonicalize()
        .map_err(|e| format!("{path}: {e}"))?;
    if !file.starts_with(&cache_dir) {
        return Err(format!("{path} is outside the attachment cache"));
    }
    let file_name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let parts_dir = file.with_file_name(format!("{file_name}.parts"));
    tokio::task::spawn_blocking(move || {
        let raw = std::fs::read(&file).map_err(|e| e.to_string())?;
        imap_client::parse_eml_preview(&raw, &parts_dir)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn imap_set_flags(
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
    flags: Vec<String>,
    add: bool,
) -> Result<(), String> {
    if uids.is_empty() {
        return Ok(());
    }

    let mut session = imap_client::connect(&config).await?;

    let uid_set: String = uids
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(",");

    let flag_op = if add { "+FLAGS" } else { "-FLAGS" };

    // Format flags like "(\Seen \Flagged)"
    let flags_str = format!(
        "({})",
        flags
            .iter()
            .map(|f| {
                // Ensure flags have the backslash prefix if they're standard flags
                if f.starts_with('\\') {
                    f.clone()
                } else {
                    format!("\\{f}")
                }
            })
            .collect::<Vec<_>>()
            .join(" ")
    );

    imap_client::set_flags(&mut session, &folder, &uid_set, flag_op, &flags_str).await?;
    let _ = session.logout().await;
    Ok(())
}

#[tauri::command]
pub async fn imap_move_messages(
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
    destination: String,
) -> Result<(), String> {
    if uids.is_empty() {
        return Ok(());
    }

    let mut session = imap_client::connect(&config).await?;

    let uid_set: String = uids
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(",");

    imap_client::move_messages(&mut session, &folder, &uid_set, &destination).await?;
    let _ = session.logout().await;
    Ok(())
}

#[tauri::command]
pub async fn imap_delete_messages(
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
) -> Result<(), String> {
    if uids.is_empty() {
        return Ok(());
    }

    let mut session = imap_client::connect(&config).await?;

    let uid_set: String = uids
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(",");

    imap_client::delete_messages(&mut session, &folder, &uid_set).await?;
    let _ = session.logout().await;
    Ok(())
}

#[tauri::command]
pub async fn imap_get_folder_status(
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    folder: String,
) -> Result<ImapFolderStatus, String> {
    let (mut session, key) = pool.acquire(&config).await?;
    match imap_client::get_folder_status(&mut session, &folder).await {
        Ok(status) => {
            pool.release(key, session).await;
            Ok(status)
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn imap_fetch_attachment(
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    folder: String,
    uid: u32,
    part_id: String,
) -> Result<String, String> {
    log::debug!("[imap_fetch_attachment: folder={folder} uid={uid} part={part_id}");
    let t0 = std::time::Instant::now();
    // Use the RAW-TCP path (not the pooled async-imap session): async-imap's
    // response parser loops forever on DavMail's BODY[part] framing (32 GB RSS).
    // The raw path parses the literal manually and is immune — same mechanism the
    // download-to-file path uses. `pool` is intentionally unused here now.
    let _ = &pool;
    match imap_client::raw_fetch_attachment_base64(&config, &folder, uid, &part_id).await {
        Ok(data) => {
            log::debug!("[CID-DBG] fetch OK in {}ms uid={uid} part={part_id}", t0.elapsed().as_millis());
            Ok(data)
        }
        Err(e) => {
            log::warn!("[CID-DBG] fetch failed in {}ms uid={uid} part={part_id}: {e}", t0.elapsed().as_millis());
            Err(e)
        }
    }
}

/// Progress event emitted during attachment downloads. Payload is JSON-serialised
/// and sent as a Tauri event `attachment-download-progress` to all windows.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentDownloadProgress {
    attachment_id: String,
    downloaded: u64,
    total: u64,
}

fn emit_progress(app: &tauri::AppHandle, id: &str, downloaded: u64, total: u64) {
    use tauri::Emitter;
    let _ = app.emit("attachment-download-progress", AttachmentDownloadProgress {
        attachment_id: id.to_string(),
        downloaded,
        total,
    });
}

/// Download an IMAP attachment directly to a user-chosen path with real
/// byte-level progress. Binary data stays in Rust — never crosses the WKWebView
/// IPC bridge. Uses the raw-TCP path which is immune to the async-imap parser
/// hang on large attachments and exposes genuine network progress via the IMAP
/// literal size. `total_size` is only a hint; the real total comes from the wire.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri IPC signature — each param is a named invoke() arg
pub async fn imap_download_attachment_to_path(
    app: tauri::AppHandle,
    config: ImapConfig,
    folder: String,
    uid: u32,
    part_id: String,
    dest_path: String,
    attachment_id: String,
    total_size: u64,
) -> Result<(), String> {
    let _ = total_size; // real total is reported by the IMAP literal
    let mut last_pct: i64 = -1;
    imap_client::raw_download_attachment_to_file(
        &config,
        &folder,
        uid,
        &part_id,
        &dest_path,
        |downloaded, total| {
            let pct = if total > 0 { (downloaded as i64 * 100) / total as i64 } else { 0 };
            if pct != last_pct {
                last_pct = pct;
                emit_progress(&app, &attachment_id, downloaded, total);
            }
        },
    )
    .await
}

/// Download a Gmail attachment directly to a user-chosen path with real
/// byte-level progress. Binary data stays in Rust — never crosses the WKWebView
/// IPC bridge. Streams the HTTP response so progress reflects actual bytes
/// transferred rather than synthetic milestones.
#[tauri::command]
pub async fn gmail_download_attachment_to_path(
    app: tauri::AppHandle,
    access_token: String,
    message_id: String,
    gmail_attachment_id: String,
    dest_path: String,
    attachment_id: String,
    total_size: u64,
) -> Result<(), String> {
    use base64::Engine;

    let url = format!(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/{}/attachments/{}",
        message_id, gmail_attachment_id
    );

    let client = reqwest::Client::new();
    let mut res = client
        .get(&url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("Gmail API error: HTTP {}", res.status()));
    }

    // Gmail wraps the attachment in JSON; the base64url `data` field is ~33% larger
    // than the file. Stream the JSON body and report progress against its length.
    let total = res.content_length().unwrap_or(total_size).max(1);
    emit_progress(&app, &attachment_id, 0, total);

    let mut body: Vec<u8> = Vec::new();
    let mut downloaded: u64 = 0;
    let mut last_pct: i64 = -1;
    while let Some(chunk) = res.chunk().await.map_err(|e| format!("Network error: {e}"))? {
        body.extend_from_slice(&chunk);
        downloaded += chunk.len() as u64;
        let pct = (downloaded as i64 * 100) / total as i64;
        if pct != last_pct {
            last_pct = pct;
            emit_progress(&app, &attachment_id, downloaded.min(total), total);
        }
    }

    let attachment: GmailAttachmentResponse = serde_json::from_slice(&body)
        .map_err(|e| format!("Response parse error: {e}"))?;

    let base64_data = attachment.data.replace('-', "+").replace('_', "/");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.as_bytes())
        .map_err(|e| format!("Base64 decode failed: {e}"))?;

    if let Some(parent) = std::path::Path::new(&dest_path).parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Cannot create destination directory: {e}"))?;
    }
    std::fs::write(&dest_path, &bytes)
        .map_err(|e| format!("Failed to write file: {e}"))?;

    emit_progress(&app, &attachment_id, total, total);
    Ok(())
}

/// Background attachment pre-caching: fetch from IMAP and write to disk entirely in Rust.
/// The binary data never crosses the WKWebView IPC bridge, which prevents the ~70MB-per-MB
/// memory explosion caused by base64 JSON serialisation over XPC.
#[tauri::command]
pub async fn imap_cache_attachment(
    app: tauri::AppHandle,
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    message_id: String,
    part_id: String,
    attachment_db_id: String,
) -> Result<u32, String> {
    use base64::Engine;

    // Look up imap_folder + imap_uid stored in the messages table.
    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");
    let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?;

    let (folder, uid): (String, u32) = conn
        .query_row(
            "SELECT imap_folder, imap_uid FROM messages WHERE id = ?1",
            rusqlite::params![message_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?)),
        )
        .map_err(|e| format!("message not found or missing IMAP metadata: {e}"))?;

    // Fetch the attachment body via IMAP — result is a base64 string (stays in Rust).
    let (mut session, key) = pool.acquire(&config).await?;
    let base64_str = match imap_client::fetch_attachment(&mut session, &folder, uid, &part_id).await {
        Ok(s) => { pool.release(key, session).await; s }
        Err(e) => return Err(e),
    };

    // Decode base64 → raw bytes (still in Rust, never touches WKWebView).
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_str.as_bytes())
        .map_err(|e| format!("base64 decode failed: {e}"))?;
    let size = bytes.len() as u32;

    // Write to AppData/attachment_cache/{hash}.
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let cache_dir = app_data.join("attachment_cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| format!("create cache dir: {e}"))?;

    let file_name = djb2_hash(&attachment_db_id);
    let rel_path = format!("attachment_cache/{file_name}");
    std::fs::write(app_data.join(&rel_path), &bytes)
        .map_err(|e| format!("write attachment cache: {e}"))?;

    // Update attachments table — mirrors what cacheManager.ts does from JS.
    conn.execute(
        "UPDATE attachments SET local_path = ?1, cached_at = unixepoch(), cache_size = ?2 WHERE id = ?3",
        rusqlite::params![rel_path, size as i64, attachment_db_id],
    )
    .map_err(|e| format!("DB update failed: {e}"))?;

    Ok(size)
}

/// Map MIME type to a file extension so WebKit can skip MIME sniffing and route
/// the asset through CoreGraphics hardware acceleration immediately.
fn mime_to_ext(mime: Option<&str>) -> &'static str {
    match mime {
        Some(m) if m.starts_with("image/jpeg") || m.starts_with("image/jpg") => ".jpg",
        Some(m) if m.starts_with("image/png")  => ".png",
        Some(m) if m.starts_with("image/gif")  => ".gif",
        Some(m) if m.starts_with("image/webp") => ".webp",
        Some(m) if m.starts_with("image/svg")  => ".svg",
        _ => ".img",
    }
}

/// Force jemalloc to immediately return all dirty pages to the OS via MADV_DONTNEED.
/// Counteracts macOS MADV_FREE behaviour where freed pages stay in physical footprint
/// until the OS decides to reclaim them (which it doesn't under abundant RAM).
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn jemalloc_purge_all() {
    // arena index 4294967295 == MALLCTL_ARENAS_ALL — applies to every arena
    unsafe {
        tikv_jemalloc_sys::mallctl(
            c"arena.4294967295.purge".as_ptr() as *const _,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
        );
    }
}
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn jemalloc_purge_all() {}

/// DJB2 double-hash → base-36 filename, matching the JS `hashFileName()` in cacheManager.ts.
fn djb2_hash(id: &str) -> String {
    let mut h1: u32 = 5381;
    let mut h2: u32 = 52711;
    for cu in id.encode_utf16() {
        let cu = cu as u32;
        h1 = h1.wrapping_mul(33) ^ cu;
        h2 = h2.wrapping_mul(33) ^ cu;
    }
    format!("{}_{}", to_base36(h1), to_base36(h2))
}

fn to_base36(mut n: u32) -> String {
    if n == 0 { return "0".to_string(); }
    let digits: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(digits[(n % 36) as usize]);
        n /= 36;
    }
    buf.reverse();
    String::from_utf8(buf).unwrap()
}

/// Fetch and cache all CID inline images for one or more emails in a single
/// Rust command.
///
/// Requests are grouped by `message_id` and each distinct message is downloaded
/// exactly ONCE (`BODY.PEEK[]`), with every requested Content-ID sliced out of
/// that single parse. This replaces the old one-`BODY.PEEK[]`-per-image loop,
/// which re-downloaded the whole message for each inline image — quadratic on
/// DavMail for signature/newsletter emails with many embedded logos.
///
/// Memory: one message's decoded inline parts are held at once (O(sum of that
/// message's inline images)), then dropped and the pages returned to the OS via
/// `jemalloc_purge_all()` before the next message — footprint stays bounded to a
/// single email, not the whole batch.
///
/// JS receives only local file paths (strings); binary data never crosses the
/// WKWebView XPC bridge.
#[tauri::command]
pub async fn imap_batch_resolve_cid_images(
    app: tauri::AppHandle,
    config: ImapConfig,
    requests: Vec<CidImageRequest>,
) -> Result<Vec<CidImageResult>, String> {
    if requests.is_empty() {
        return Ok(vec![]);
    }

    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let cache_dir = app_data.join("attachment_cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| format!("create cache dir: {e}"))?;

    // rusqlite::Connection contains RefCell (not Sync) so it must never be held
    // across an .await point. We open it once and use it only in synchronous sections
    // (before and after each async IMAP fetch) to satisfy the Send bound on the future.
    let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?;

    // Group request indices by message_id (preserve first-seen order) so every
    // distinct message is fetched exactly ONCE, not once per inline image.
    use std::collections::HashMap;
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, req) in requests.iter().enumerate() {
        groups
            .entry(req.message_id.clone())
            .or_insert_with(|| {
                order.push(req.message_id.clone());
                Vec::new()
            })
            .push(i);
    }

    let mut results: Vec<CidImageResult> = Vec::with_capacity(requests.len());

    for message_id in &order {
        let idxs = &groups[message_id];

        // --- Phase 1: synchronous DB lookup (no await, conn safe to use) ---
        let lookup: Result<(String, u32), String> = conn
            .query_row(
                "SELECT imap_folder, imap_uid FROM messages WHERE id = ?1",
                rusqlite::params![message_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?)),
            )
            .map_err(|e| format!("message lookup: {e}"));

        let (folder, uid) = match lookup {
            Ok(v) => v,
            Err(e) => { log::warn!("[CID] skip msg {message_id}: {e}"); continue; }
        };

        // --- Phase 2: ONE raw-TCP full-message fetch, all CIDs sliced locally ---
        //
        // The async-imap-based paths hang on DavMail (Exchange/EWS → IMAP gateway):
        // BODY.PEEK[part_id] mangles the per-part response, and BODY.PEEK[] via the
        // session pool also stalls (the parser doesn't yield to the runtime,
        // defeating tokio::time::timeout). Raw TCP + manual literal parsing — the
        // same path the sync fallback uses — completes reliably. We fetch the body
        // once and match every requested Content-ID against it, so an email with N
        // inline images costs one message download instead of N.
        let cids: Vec<String> = idxs
            .iter()
            .filter_map(|&i| {
                requests[i]
                    .content_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .collect();
        if cids.is_empty() {
            continue;
        }

        let cid_map =
            match imap_client::raw_fetch_cid_attachments_batch(&config, &folder, uid, &cids).await {
                Ok(m) => m,
                Err(e) => {
                    log::warn!("[CID] batch fetch failed for msg {message_id}: {e}");
                    continue;
                }
            };

        // --- Phase 3: synchronous write + DB update per image (no await) ---
        // raw_fetch_cid_attachments_batch already returns decoded bytes.
        for &i in idxs {
            let req = &requests[i];
            let cid = match req.content_id.as_deref().filter(|s| !s.is_empty()) {
                Some(c) => c.trim().trim_matches(|ch| ch == '<' || ch == '>'),
                None => continue,
            };
            let Some(bytes) = cid_map.get(cid) else {
                log::warn!("[CID] cid {cid} not found in msg {message_id}");
                continue;
            };

            let outcome: Result<CidImageResult, String> = (|| {
                let size = bytes.len() as u32;

                // Include MIME-derived extension so WebKit identifies the image type
                // immediately (CoreGraphics fast-path) without MIME sniffing the raw bytes.
                let ext = mime_to_ext(req.mime_type.as_deref());
                let file_name = djb2_hash(&req.attachment_db_id);
                let rel_path = format!("attachment_cache/{file_name}{ext}");
                std::fs::write(app_data.join(&rel_path), bytes)
                    .map_err(|e| format!("write cache: {e}"))?;

                conn.execute(
                    "UPDATE attachments SET local_path = ?1, cached_at = unixepoch(), cache_size = ?2 WHERE id = ?3",
                    rusqlite::params![rel_path, size as i64, req.attachment_db_id],
                )
                .map_err(|e| format!("DB update: {e}"))?;

                Ok(CidImageResult {
                    attachment_db_id: req.attachment_db_id.clone(),
                    local_path: rel_path,
                })
            })();

            match outcome {
                Ok(r) => results.push(r),
                Err(e) => log::warn!("[CID] skip {}: {e}", req.attachment_db_id),
            }
        }

        // Return the message's decoded pages to the OS before the next message
        // (MADV_DONTNEED — counteracts macOS MADV_FREE retaining freed pages).
        drop(cid_map);
        jemalloc_purge_all();
    }

    Ok(results)
}

/// Download every attachment of one or more IMAP messages to disk, fetching each
/// distinct message only ONCE.
///
/// The per-attachment path (`imap_download_attachment_to_path`) issues a fresh
/// connection + `BODY.PEEK[part_id]` per file. On DavMail that per-part fetch is
/// mangled into a near-full-message transfer, so downloading N attachments of a
/// single email pulled ~N × the message — minutes of transfer that could saturate
/// the link and flip the app to "offline". Here requests are grouped by
/// `message_id` and each group is served by a single `BODY.PEEK[]` fetch with all
/// parts sliced out locally, so one email is always one message download.
///
/// Binary data never crosses the WKWebView bridge — Rust writes straight to the
/// destination paths; JS receives only per-file ok/error.
#[tauri::command]
pub async fn imap_batch_download_attachments(
    app: tauri::AppHandle,
    config: ImapConfig,
    requests: Vec<AttachmentDownloadRequest>,
) -> Result<Vec<AttachmentDownloadResult>, String> {
    use std::collections::HashMap;

    if requests.is_empty() {
        return Ok(vec![]);
    }

    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");
    let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?;

    // Group request indices by message_id, preserving first-seen message order.
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, r) in requests.iter().enumerate() {
        groups
            .entry(r.message_id.clone())
            .or_insert_with(|| {
                order.push(r.message_id.clone());
                Vec::new()
            })
            .push(i);
    }

    let mut results: Vec<AttachmentDownloadResult> = Vec::with_capacity(requests.len());

    for message_id in &order {
        let idxs = &groups[message_id];

        // --- Phase 1: resolve folder/uid (sync DB, no await) ---
        let lookup: Result<(String, u32), String> = conn
            .query_row(
                "SELECT imap_folder, imap_uid FROM messages WHERE id = ?1",
                rusqlite::params![message_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?)),
            )
            .map_err(|e| format!("message lookup: {e}"));

        let (folder, uid) = match lookup {
            Ok(v) => v,
            Err(e) => {
                for &i in idxs {
                    results.push(AttachmentDownloadResult {
                        db_id: requests[i].db_id.clone(),
                        ok: false,
                        error: Some(e.clone()),
                    });
                }
                continue;
            }
        };

        // --- Phase 2: ONE full-message fetch, all parts sliced locally ---
        // Byte progress of the message literal is emitted under EVERY request's
        // db_id in the group: each UI surface (folder-download bar, drag
        // per-item %, preview modal) listens keyed to its own attachment id, so
        // all of them see the (single) big transfer moving instead of sitting
        // still until files are written.
        let part_ids: Vec<String> = idxs.iter().map(|&i| requests[i].part_id.clone()).collect();
        let progress_ids: Vec<String> = idxs.iter().map(|&i| requests[i].db_id.clone()).collect();
        let progress_app = app.clone();
        let mut last_pct: i64 = -1;
        let mut emit_literal_progress = move |downloaded: u64, total: u64| {
            let pct = if total > 0 { (downloaded as i64 * 100) / total as i64 } else { 0 };
            if pct != last_pct {
                last_pct = pct;
                for id in &progress_ids {
                    emit_progress(&progress_app, id, downloaded, total);
                }
            }
        };
        let parts_map =
            match imap_client::raw_fetch_message_parts(
                &config,
                &folder,
                uid,
                &part_ids,
                Some(&mut emit_literal_progress),
            )
            .await
            {
                Ok(m) => m,
                Err(e) => {
                    log::warn!("[batch-download] fetch failed for {message_id}: {e}");
                    for &i in idxs {
                        results.push(AttachmentDownloadResult {
                            db_id: requests[i].db_id.clone(),
                            ok: false,
                            error: Some(e.clone()),
                        });
                    }
                    continue;
                }
            };

        // --- Phase 3: write each part to its destination (sync, no await) ---
        for &i in idxs {
            let req = &requests[i];
            let result = match parts_map.get(&req.part_id) {
                Some(bytes) => {
                    let total = bytes.len() as u64;
                    emit_progress(&app, &req.db_id, total, total);
                    let write_res = (|| {
                        if let Some(parent) = std::path::Path::new(&req.dest_path).parent() {
                            std::fs::create_dir_all(parent)
                                .map_err(|e| format!("create dir: {e}"))?;
                        }
                        std::fs::write(&req.dest_path, bytes).map_err(|e| format!("write: {e}"))
                    })();
                    match write_res {
                        Ok(()) => AttachmentDownloadResult {
                            db_id: req.db_id.clone(),
                            ok: true,
                            error: None,
                        },
                        Err(e) => AttachmentDownloadResult {
                            db_id: req.db_id.clone(),
                            ok: false,
                            error: Some(e),
                        },
                    }
                }
                None => AttachmentDownloadResult {
                    db_id: req.db_id.clone(),
                    ok: false,
                    error: Some(format!("part {} not found in message", req.part_id)),
                },
            };
            results.push(result);
        }

        // Return the parsed-message pages to the OS before the next message.
        drop(parts_map);
        jemalloc_purge_all();
    }

    Ok(results)
}

#[derive(serde::Deserialize)]
struct GmailAttachmentResponse {
    data: String,
}

/// Fetch a Gmail attachment via Rust HTTP client and cache it directly.
/// Eliminates passing massive base64 JSON strings across the Tauri IPC bridge.
#[tauri::command]
pub async fn gmail_fetch_and_cache_attachment(
    app: tauri::AppHandle,
    access_token: String,
    message_id: String,
    gmail_attachment_id: String,
    attachment_db_id: String,
) -> Result<String, String> {
    use base64::Engine;

    let url = format!(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/{}/attachments/{}",
        message_id, gmail_attachment_id
    );

    let client = reqwest::Client::new();
    let res = client
        .get(&url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("HTTP error: {}", e))?;

    if !res.status().is_success() {
        return Err(format!("Gmail API error: {}", res.status()));
    }

    let attachment: GmailAttachmentResponse = res
        .json()
        .await
        .map_err(|e| format!("JSON parse error: {}", e))?;

    // Normalize URL-safe base64 -> standard
    let base64_data = attachment.data.replace('-', "+").replace('_', "/");
    
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let cache_dir = app_data.join("attachment_cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;

    let file_name = djb2_hash(&attachment_db_id);
    let rel_path = format!("attachment_cache/{}", file_name);

    {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(base64_data.as_bytes())
            .map_err(|e| format!("Base64 decode error: {}", e))?;
        let size = bytes.len() as i64;
        std::fs::write(app_data.join(&rel_path), &bytes).map_err(|e| e.to_string())?;

        let db_path = app_data.join("melo.db");
        let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE attachments SET local_path=?1, cached_at=unixepoch(), cache_size=?2 WHERE id=?3",
            rusqlite::params![rel_path, size, attachment_db_id],
        ).map_err(|e| e.to_string())?;
    }

    jemalloc_purge_all();
    Ok(rel_path)
}

/// Cache a Gmail attachment entirely in Rust: decode base64 → write to disk → update DB.
///
/// Eliminates the JS-side Uint8Array allocation and the XPC binary transfer that
/// writeFile (Tauri FS plugin) would otherwise require. JS only sends the base64
/// string it already has from the Gmail API response — no additional allocations.
#[tauri::command]
pub async fn cache_attachment_b64(
    app: tauri::AppHandle,
    att_id: String,
    base64_data: String,
) -> Result<String, String> {
    use base64::Engine;

    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let cache_dir = app_data.join("attachment_cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;

    let file_name = djb2_hash(&att_id);
    let rel_path = format!("attachment_cache/{file_name}");

    {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(base64_data.as_bytes())
            .map_err(|e| e.to_string())?;
        let size = bytes.len() as i64;
        std::fs::write(app_data.join(&rel_path), &bytes).map_err(|e| e.to_string())?;
        // `bytes` drops here — jemalloc marks pages free before DB write below

        let db_path = app_data.join("melo.db");
        let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE attachments SET local_path=?1, cached_at=unixepoch(), cache_size=?2 WHERE id=?3",
            rusqlite::params![rel_path, size, att_id],
        ).map_err(|e| e.to_string())?;
    }

    jemalloc_purge_all();
    Ok(rel_path)
}

#[tauri::command]
pub async fn imap_append_message(
    config: ImapConfig,
    folder: String,
    flags: Option<String>,
    internal_date: Option<String>,
    raw_message: String,
) -> Result<u32, String> {
    let mut session = imap_client::connect(&config).await?;

    // raw_message is base64url-encoded; decode it
    let raw_bytes = base64url_decode(&raw_message)?;

    let flags_ref = flags.as_deref();
    let uid = imap_client::append_message(
        &mut session,
        &folder,
        flags_ref,
        internal_date.as_deref(),
        &raw_bytes,
    )
    .await?;
    let _ = session.logout().await;
    Ok(uid)
}

fn base64url_decode(input: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    let engine = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    // Some sources (e.g. Gmail's `raw` field) may include trailing `=` padding
    // even though URL_SAFE_NO_PAD forbids it — strip it before decoding.
    let trimmed = input.trim_end_matches('=');
    engine
        .decode(trimmed)
        .map_err(|e| format!("base64url decode failed: {e}"))
}

#[tauri::command]
pub async fn imap_search_folder(
    config: ImapConfig,
    folder: String,
    since_date: Option<String>,
) -> Result<ImapFolderSearchResult, String> {
    let mut session = imap_client::connect(&config).await?;
    let result = imap_client::search_folder(&mut session, &folder, since_date).await;
    let _ = session.logout().await;
    result
}

#[tauri::command]
pub async fn imap_sync_folder(
    pool: tauri::State<'_, ImapSessionPool>,
    sync_semaphore: tauri::State<'_, SyncSemaphore>,
    config: ImapConfig,
    folder: String,
    batch_size: u32,
    since_date: Option<String>,
) -> Result<ImapFolderSyncResult, String> {
    // Phase 1: Implementazione Backpressure (Semafori)
    let _permit = sync_semaphore.semaphore.acquire().await
        .map_err(|e| format!("semaphore acquire: {e}"))?;

    let (mut session, key) = pool.acquire(&config).await?;
    match imap_client::sync_folder(&mut session, &folder, batch_size, since_date, &crate::imap::auth_results::AuthTrust::from_config(&config)).await {
        Ok(result) => {
            pool.release(key, session).await;
            Ok(result)
        }
        Err(e) => Err(e), // session dropped → connection closed
    }
}

#[tauri::command]
pub async fn imap_fetch_list_headers(
    config: ImapConfig,
    folder: String,
    uid_range: String,
    whole_header: bool,
) -> Result<Vec<ImapListHeaders>, String> {
    imap_client::raw_fetch_list_headers(&config, &folder, &uid_range, whole_header).await
}

#[tauri::command]
pub async fn imap_raw_fetch_diagnostic(
    config: ImapConfig,
    folder: String,
    uid_range: String,
) -> Result<String, String> {
    imap_client::raw_fetch_diagnostic(&config, &folder, &uid_range).await
}

#[tauri::command]
pub async fn imap_delta_check(
    pool: tauri::State<'_, ImapSessionPool>,
    config: ImapConfig,
    folders: Vec<DeltaCheckRequest>,
) -> Result<Vec<DeltaCheckResult>, String> {
    log::debug!("[imap_delta_check: {} folders", folders.len());
    // Pooled: the once-per-cycle batch check reuses a live session instead of
    // forcing a fresh LOGIN every 60s.
    let skip_range_search = pool.skip_range_search(&config).await;

    // The SINCE-date fallback is rate-limited per folder on servers whose range
    // search works (it is a backstop there, and the authoritative reconcile in the
    // TS layer is the real safety net). Servers with a broken range search ignore
    // this and always run it — see `should_probe_since`.
    let mut since_probe_allowed = std::collections::HashSet::new();
    for f in &folders {
        if pool.should_probe_since(&config, &f.folder).await {
            since_probe_allowed.insert(f.folder.clone());
        }
    }
    let run_range_sanity_probe = !skip_range_search && pool.needs_range_sanity_probe(&config).await;

    let (mut session, key) = pool.acquire(&config).await?;
    match imap_client::delta_check_folders(
        &mut session,
        &folders,
        skip_range_search,
        &since_probe_allowed,
        run_range_sanity_probe,
    )
    .await
    {
        Ok(outcome) => {
            pool.release(key, session).await;
            if outcome.range_probe_ran {
                pool.mark_range_probe_done(&config).await;
            }
            if outcome.range_search_confirmed_unreliable {
                pool.mark_no_range_search(&config).await;
            }
            for folder in &outcome.since_probed_folders {
                pool.mark_since_probed(&config, folder).await;
            }
            Ok(outcome.results)
        }
        Err(e) => Err(e),
    }
}

/// Fetch messages from IMAP but keep body_html in a Rust-side BodyCache.
/// Returns ImapFetchResultMeta (no body_html) over the Tauri IPC bridge so
/// WebKit never has to deserialise multi-megabyte HTML strings.
/// After writing the message metadata to SQLite, call imap_flush_bodies to
/// have Rust write the HTML bodies directly from the cache into the DB.
#[tauri::command]
pub async fn imap_fetch_messages_buffered(
    pool: tauri::State<'_, ImapSessionPool>,
    body_cache: tauri::State<'_, BodyCache>,
    sync_semaphore: tauri::State<'_, SyncSemaphore>,
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
) -> Result<ImapFetchResultMeta, String> {
    if uids.is_empty() {
        return Err("No UIDs provided".to_string());
    }
    log::debug!("[imap_fetch_messages_buffered: folder={folder} uids={}", uids.len());

    let _permit = sync_semaphore.semaphore.acquire().await
        .map_err(|e| format!("semaphore acquire: {e}"))?;

    let uid_set: String = uids
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(",");

    let fetch_result: ImapFetchResult = if pool.needs_raw_fetch(&config).await {
        log::debug!("[imap_fetch_messages_buffered] server already confirmed raw-fetch-only, skipping async-imap attempt for folder {folder}");
        imap_client::raw_fetch_messages(&config, &folder, &uid_set).await?
    } else {
        let (mut session, key) = pool.acquire(&config).await?;
        let result = imap_client::fetch_messages(&mut session, &folder, &uid_set, &crate::imap::auth_results::AuthTrust::from_config(&config)).await;

        match result {
            Ok(r) => {
                pool.release(key, session).await;
                r
            }
            Err(e) if e.starts_with("ASYNC_IMAP_EMPTY:") => {
                log::info!("Falling back to raw TCP fetch for folder {folder} (buffered)");
                pool.mark_raw_fetch_only(&config).await;
                imap_client::raw_fetch_messages(&config, &folder, &uid_set).await?
            }
            Err(e) => return Err(e),
        }
    };

    let mut meta_messages = Vec::with_capacity(fetch_result.messages.len());
    {
        let mut cache = body_cache
            .lock()
            .map_err(|e| format!("body cache lock: {e}"))?;

        for msg in fetch_result.messages.into_iter() {
            if msg.body_html.is_some() || msg.body_text.is_some() {
                cache.insert(
                    (msg.folder.clone(), msg.uid),
                    BodyEntry {
                        body_html: msg.body_html,
                        body_text: msg.body_text,
                    },
                );
            }

            meta_messages.push(ImapMessageMeta {
                uid: msg.uid,
                folder: msg.folder,
                message_id: msg.message_id,
                in_reply_to: msg.in_reply_to,
                references: msg.references,
                from_address: msg.from_address,
                from_name: msg.from_name,
                to_addresses: msg.to_addresses,
                cc_addresses: msg.cc_addresses,
                bcc_addresses: msg.bcc_addresses,
                reply_to: msg.reply_to,
                subject: msg.subject,
                date: msg.date,
                is_read: msg.is_read,
                is_starred: msg.is_starred,
                is_draft: msg.is_draft,
                snippet: msg.snippet,
                raw_size: msg.raw_size,
                list_unsubscribe: msg.list_unsubscribe,
                list_unsubscribe_post: msg.list_unsubscribe_post,
                auth_results: msg.auth_results,
                attachments: msg.attachments,
            });
        }
    }

    Ok(ImapFetchResultMeta {
        messages: meta_messages,
        folder_status: fetch_result.folder_status,
    })
}

/// Drain body_html + body_text for the given (folder, uid) pairs from BodyCache and
/// write them directly to SQLite via rusqlite — no WebKit involved on either path.
/// Must be called (and awaited) after TypeScript has upserted the message metadata rows.
/// Returns the number of rows updated.
#[tauri::command]
pub async fn imap_flush_bodies(
    app: tauri::AppHandle,
    body_cache: tauri::State<'_, BodyCache>,
    account_id: String,
    folder: String,
    uids: Vec<u32>,
) -> Result<u32, String> {
    if uids.is_empty() {
        return Ok(0);
    }

    // Drain the requested entries; unknown UIDs (skipped/deduped) are silently ignored.
    let entries: Vec<(u32, BodyEntry)> = {
        let mut cache = body_cache
            .lock()
            .map_err(|e| format!("body cache lock: {e}"))?;
        uids.iter()
            .filter_map(|&uid| cache.remove(&(folder.clone(), uid)).map(|e| (uid, e)))
            .collect()
    };

    if entries.is_empty() {
        return Ok(0);
    }

    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");

    // WAL mode: one writer at a time, but readers are never blocked.
    let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?;

    // Phase 2: SQLite Sink Optimization
    conn.execute_batch(
        "PRAGMA cache_size = -2000; \
         PRAGMA journal_mode = WAL; \
         PRAGMA synchronous = NORMAL;"
    ).map_err(|e| e.to_string())?;

    let mut count = 0u32;
    for (uid, entry) in entries {
        let message_id = format!("imap-{account_id}-{folder}-{uid}");
        let rows = conn
            .execute(
                // COALESCE mirrors the TypeScript upsertMessage pattern:
                // only overwrite if the existing DB value is NULL.
                "UPDATE messages \
                 SET body_html = COALESCE(?1, body_html), \
                     body_text = COALESCE(?2, body_text) \
                 WHERE id = ?3 AND account_id = ?4",
                rusqlite::params![entry.body_html, entry.body_text, message_id, account_id],
            )
            .map_err(|e| format!("flush body uid {uid}: {e}"))?;
        if rows > 0 {
            count += 1;
        }
    }

    log::debug!("[imap_flush_bodies] Wrote {count} HTML bodies for folder={folder} account={account_id}");
    Ok(count)
}

// ---------- Zero-IPC sync commands ----------
// These commands fetch from IMAP and write ALL SQL via rusqlite,
// so WebKit never receives or allocates memory for message content.

/// Server UIDs in `folder` already represented by a local draft row whose id is
/// NOT the UID-derived `imap-{account}-{folder}-{uid}` — i.e. the composer's
/// stable-UUID draft row stamped with its latest autosave copy's coordinates.
/// The sync must not import those copies as a second draft (see Filter 1b).
fn load_draft_coord_uids(
    conn: &rusqlite::Connection,
    account_id: &str,
    folder: &str,
) -> Result<std::collections::HashSet<u32>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT imap_uid FROM messages \
             WHERE account_id = ?1 AND imap_folder = ?2 AND is_draft = 1 \
               AND imap_uid IS NOT NULL \
               AND id <> ('imap-' || ?1 || '-' || ?2 || '-' || imap_uid)",
        )
        .map_err(|e| e.to_string())?;
    let uids = stmt
        .query_map(rusqlite::params![account_id, folder], |r| r.get::<_, u32>(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(uids)
}

/// Writes a Gmail thread's attachments: for every message that has any, the set
/// sent now REPLACES the message's rows. The row id used to embed Gmail's
/// `attachmentId`, an opaque token that changes on every `messages.get`, so each
/// re-store of a thread inserted a whole new set of rows next to the old ones
/// (one message held 248 copies of the same .docx). Ids are now built from the
/// part id (stable: Gmail messages are immutable), and rows of the message not in
/// the new set are dropped — after handing their cached file (local_path,
/// cached_at, cache_size) to the new row with the same name and size, so an
/// attachment already downloaded is not fetched again. A message that sends no
/// attachments keeps its rows untouched.
fn store_gmail_attachments(
    conn: &rusqlite::Connection,
    account_id: &str,
    attachments: &[GmailAttachment],
) -> Result<(), String> {
    use std::collections::{BTreeMap, HashSet};

    let mut by_message: BTreeMap<&str, Vec<&GmailAttachment>> = BTreeMap::new();
    for att in attachments {
        by_message.entry(att.message_id.as_str()).or_default().push(att);
    }

    for (message_id, atts) in by_message {
        for att in &atts {
            conn.execute(
                "INSERT INTO attachments \
                 (id, message_id, account_id, filename, mime_type, size, \
                  gmail_attachment_id, imap_part_id, content_id, is_inline) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,NULL,?8,?9) \
                 ON CONFLICT(id) DO UPDATE SET \
                   filename=?4, mime_type=?5, size=?6, \
                   gmail_attachment_id=?7, content_id=?8, is_inline=?9",
                rusqlite::params![
                    att.id,
                    att.message_id,
                    account_id,
                    att.filename,
                    att.mime_type,
                    att.size.map(|v| v as i64),
                    att.gmail_attachment_id,
                    att.content_id,
                    att.is_inline as i32,
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        let keep: HashSet<&str> = atts.iter().map(|a| a.id.as_str()).collect();
        struct Row {
            id: String,
            filename: Option<String>,
            size: Option<i64>,
            local_path: Option<String>,
            cached_at: Option<i64>,
            cache_size: Option<i64>,
        }
        let rows: Vec<Row> = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, filename, size, local_path, cached_at, cache_size \
                     FROM attachments WHERE account_id = ?1 AND message_id = ?2",
                )
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map(rusqlite::params![account_id, message_id], |r| {
                    Ok(Row {
                        id: r.get(0)?,
                        filename: r.get(1)?,
                        size: r.get(2)?,
                        local_path: r.get(3)?,
                        cached_at: r.get(4)?,
                        cache_size: r.get(5)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            mapped.collect::<Result<_, _>>().map_err(|e| e.to_string())?
        };
        let (current, stale): (Vec<&Row>, Vec<&Row>) =
            rows.iter().partition(|r| keep.contains(r.id.as_str()));

        let mut used: HashSet<&str> = HashSet::new();
        for row in current.iter().filter(|r| r.cached_at.is_none()) {
            let donor = stale.iter().find(|o| {
                o.cached_at.is_some()
                    && !used.contains(o.id.as_str())
                    && o.filename == row.filename
                    && o.size == row.size
            });
            if let Some(donor) = donor {
                used.insert(donor.id.as_str());
                conn.execute(
                    "UPDATE attachments SET local_path = ?1, cached_at = ?2, cache_size = ?3 \
                     WHERE id = ?4",
                    rusqlite::params![donor.local_path, donor.cached_at, donor.cache_size, row.id],
                )
                .map_err(|e| e.to_string())?;
            }
        }

        for row in &stale {
            conn.execute(
                "DELETE FROM attachments WHERE id = ?1 AND account_id = ?2",
                rusqlite::params![row.id, account_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Entries of `attachment_cache` younger than this are never swept: a download
/// writes the file first and records `local_path` after it completes.
const CACHE_SWEEP_GRACE_SECS: u64 = 3600;

/// Top-level cache entry (`<hash>` dir or `<hash>[.ext]` file) a `local_path` lives in.
fn cache_entry_of(local_path: &str) -> Option<&str> {
    let rest = local_path.strip_prefix("attachment_cache/")?;
    let entry = rest.split('/').next()?;
    (!entry.is_empty()).then_some(entry)
}

/// Names of top-level cache entries no attachment row points to any more.
/// A `<file>.parts` dir (the .eml preview's extracted parts) follows its file.
/// Entries modified within the grace window are kept.
fn cache_orphans(
    entries: &[(String, u64)],
    referenced: &std::collections::HashSet<String>,
) -> Vec<String> {
    entries
        .iter()
        .filter(|(name, age_secs)| {
            if *age_secs < CACHE_SWEEP_GRACE_SECS || referenced.contains(name) {
                return false;
            }
            match name.strip_suffix(".parts") {
                Some(base) => !referenced.contains(base),
                None => true,
            }
        })
        .map(|(name, _)| name.clone())
        .collect()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSweepResult {
    removed: u32,
    freed_bytes: u64,
}

fn path_size(path: &std::path::Path) -> u64 {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => std::fs::read_dir(path)
            .map(|it| it.flatten().map(|e| path_size(&e.path())).sum())
            .unwrap_or(0),
        Ok(m) => m.len(),
        Err(_) => 0,
    }
}

/// Removes files of `attachment_cache` that no `attachments.local_path` points
/// to. Rows vanish by many routes (message delete cascade, re-sync replacing
/// rows, Gmail attachment de-dup) and none of them removes the file, while the
/// LRU eviction only walks rows — so orphans were never freed: on the field
/// install 3.3 GB of a 3.7 GB cache (limit 500 MB). A failed DB read sweeps
/// nothing.
#[tauri::command]
pub async fn sweep_attachment_cache_orphans(app: tauri::AppHandle) -> Result<CacheSweepResult, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let cache_dir = app_data.join("attachment_cache");
        if !cache_dir.is_dir() {
            return Ok(CacheSweepResult { removed: 0, freed_bytes: 0 });
        }
        let conn = rusqlite::Connection::open(app_data.join("melo.db")).map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        let referenced: std::collections::HashSet<String> = {
            let mut stmt = conn
                .prepare("SELECT local_path FROM attachments WHERE local_path IS NOT NULL")
                .map_err(|e| e.to_string())?;
            let paths = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            paths.iter().filter_map(|p| cache_entry_of(p)).map(str::to_owned).collect()
        };

        let now = std::time::SystemTime::now();
        let entries: Vec<(String, u64)> = std::fs::read_dir(&cache_dir)
            .map_err(|e| e.to_string())?
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let modified = e.metadata().ok()?.modified().ok()?;
                let age = now.duration_since(modified).map(|d| d.as_secs()).unwrap_or(0);
                Some((name, age))
            })
            .collect();

        let mut result = CacheSweepResult { removed: 0, freed_bytes: 0 };
        for name in cache_orphans(&entries, &referenced) {
            let path = cache_dir.join(&name);
            let size = path_size(&path);
            let removed = if path.is_dir() {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_file(&path)
            };
            match removed {
                Ok(()) => {
                    result.removed += 1;
                    result.freed_bytes += size;
                }
                Err(e) => log::warn!("[cache-sweep] could not remove {name}: {e}"),
            }
        }
        log::info!(
            "[cache-sweep] removed {} of {} cache entries ({} MB)",
            result.removed,
            entries.len(),
            result.freed_bytes / 1_048_576
        );
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod cache_sweep_tests {
    use super::{cache_entry_of, cache_orphans, CACHE_SWEEP_GRACE_SECS};
    use std::collections::HashSet;

    const OLD: u64 = CACHE_SWEEP_GRACE_SECS + 10;

    fn referenced(paths: &[&str]) -> HashSet<String> {
        paths.iter().filter_map(|p| cache_entry_of(p)).map(str::to_owned).collect()
    }

    #[test]
    fn maps_both_cache_layouts_to_their_top_level_entry() {
        assert_eq!(cache_entry_of("attachment_cache/1a2b_3c4d.png"), Some("1a2b_3c4d.png"));
        assert_eq!(cache_entry_of("attachment_cache/9968d102/Preventivo.pdf"), Some("9968d102"));
        assert_eq!(cache_entry_of("elsewhere/file.pdf"), None);
    }

    #[test]
    fn sweeps_only_old_entries_no_row_points_to() {
        let refs = referenced(&["attachment_cache/kept_file", "attachment_cache/keptdir/Note.pdf"]);
        let entries = vec![
            ("kept_file".to_string(), OLD),
            ("keptdir".to_string(), OLD),
            ("orphan_file.png".to_string(), OLD),
            ("orphandir".to_string(), OLD),
            ("fresh_download".to_string(), 30),
        ];
        let mut out = cache_orphans(&entries, &refs);
        out.sort();
        assert_eq!(out, vec!["orphan_file.png", "orphandir"]);
    }

    #[test]
    fn eml_parts_follow_their_file() {
        let refs = referenced(&["attachment_cache/mail_eml"]);
        let entries = vec![
            ("mail_eml.parts".to_string(), OLD),
            ("gone_eml.parts".to_string(), OLD),
        ];
        assert_eq!(cache_orphans(&entries, &refs), vec!["gone_eml.parts"]);
    }
}

#[cfg(test)]
mod gmail_attachment_store_tests {
    use super::store_gmail_attachments;
    use crate::imap::types::GmailAttachment;

    fn db() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE attachments (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, \
             account_id TEXT NOT NULL, filename TEXT, mime_type TEXT, size INTEGER, \
             gmail_attachment_id TEXT, content_id TEXT, is_inline INTEGER DEFAULT 0, \
             local_path TEXT, cached_at INTEGER, cache_size INTEGER, imap_part_id TEXT);",
        )
        .unwrap();
        conn
    }

    fn att(id: &str, msg: &str, name: &str, size: u32, token: &str) -> GmailAttachment {
        GmailAttachment {
            id: id.into(),
            message_id: msg.into(),
            filename: Some(name.into()),
            mime_type: Some("application/pdf".into()),
            size: Some(size),
            gmail_attachment_id: Some(token.into()),
            content_id: None,
            is_inline: false,
        }
    }

    fn ids(conn: &rusqlite::Connection, msg: &str) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT id FROM attachments WHERE message_id = ?1 ORDER BY id")
            .unwrap();
        stmt.query_map([msg], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
    }

    #[test]
    fn re_storing_a_message_with_a_new_token_does_not_add_rows() {
        let conn = db();
        store_gmail_attachments(&conn, "acc", &[att("m1_p2", "m1", "Note.pdf", 100, "tok-A")]).unwrap();
        store_gmail_attachments(&conn, "acc", &[att("m1_p2", "m1", "Note.pdf", 100, "tok-B")]).unwrap();
        assert_eq!(ids(&conn, "m1"), vec!["m1_p2"]);
        let token: String = conn
            .query_row("SELECT gmail_attachment_id FROM attachments WHERE id='m1_p2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(token, "tok-B");
    }

    #[test]
    fn old_token_rows_are_replaced_and_hand_over_their_cache() {
        let conn = db();
        conn.execute_batch(
            "INSERT INTO attachments (id, message_id, account_id, filename, size, local_path, cached_at, cache_size) VALUES \
             ('m1_tokOld1','m1','acc','Note.pdf',100,'/cache/note.pdf',1700,100), \
             ('m1_tokOld2','m1','acc','Note.pdf',100,NULL,NULL,NULL), \
             ('m2_tokX','m2','acc','Other.pdf',5,NULL,NULL,NULL);",
        )
        .unwrap();
        store_gmail_attachments(&conn, "acc", &[att("m1_p2", "m1", "Note.pdf", 100, "tok-C")]).unwrap();

        assert_eq!(ids(&conn, "m1"), vec!["m1_p2"]);
        let (path, cached): (String, i64) = conn
            .query_row("SELECT local_path, cached_at FROM attachments WHERE id='m1_p2'", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!((path.as_str(), cached), ("/cache/note.pdf", 1700));
        // a message not in this store keeps its rows
        assert_eq!(ids(&conn, "m2"), vec!["m2_tokX"]);
    }

    #[test]
    fn two_identical_files_in_one_message_stay_two_rows() {
        let conn = db();
        let set = [att("m1_p2", "m1", "scan.pdf", 10, "a"), att("m1_p3", "m1", "scan.pdf", 10, "b")];
        store_gmail_attachments(&conn, "acc", &set).unwrap();
        store_gmail_attachments(&conn, "acc", &set).unwrap();
        assert_eq!(ids(&conn, "m1"), vec!["m1_p2", "m1_p3"]);
    }
}

#[cfg(test)]
mod draft_coord_tests {
    use super::load_draft_coord_uids;

    fn db() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (id TEXT, account_id TEXT, imap_uid INTEGER, \
             imap_folder TEXT, is_draft INTEGER);",
        )
        .unwrap();
        conn
    }

    #[test]
    fn stable_draft_row_claims_its_server_copy() {
        let conn = db();
        // composer's stable-UUID draft, stamped with the autosave copy's coords
        conn.execute(
            "INSERT INTO messages VALUES ('9560bb79-uuid','acc',4330,'Drafts',1)",
            [],
        )
        .unwrap();
        let uids = load_draft_coord_uids(&conn, "acc", "Drafts").unwrap();
        assert!(uids.contains(&4330));
    }

    #[test]
    fn ordinary_rows_and_other_scopes_are_not_claimed() {
        let conn = db();
        conn.execute_batch(
            "INSERT INTO messages VALUES ('imap-acc-Drafts-12','acc',12,'Drafts',1); \
             INSERT INTO messages VALUES ('uuid-sent','acc',13,'Drafts',0); \
             INSERT INTO messages VALUES ('uuid-other-folder','acc',14,'INBOX.Drafts',1); \
             INSERT INTO messages VALUES ('uuid-other-acc','acc2',15,'Drafts',1); \
             INSERT INTO messages VALUES ('uuid-no-coords','acc',NULL,'Drafts',1);",
        )
        .unwrap();
        let uids = load_draft_coord_uids(&conn, "acc", "Drafts").unwrap();
        assert!(uids.is_empty(), "unexpected claims: {uids:?}");
    }
}

/// Fetch a batch of messages from IMAP and write thread placeholders, messages (with full
/// body_html + body_text), and attachments directly to SQLite via rusqlite.
/// Returns only the minimal `ImapSyncHeader` slice needed for JWZ threading (~200 B/msg).
/// WebKit IPC traffic per batch: ~1-2 KB regardless of message body size.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri IPC signature — each param is a named invoke() arg
pub async fn imap_fetch_and_store(
    app: tauri::AppHandle,
    pool: tauri::State<'_, ImapSessionPool>,
    sync_semaphore: tauri::State<'_, SyncSemaphore>,
    config: ImapConfig,
    account_id: String,
    folder: String,
    label_id: String,
    uids: Vec<u32>,
    cutoff_date: i64, // Unix timestamp in seconds; 0 = no cutoff
) -> Result<Vec<ImapSyncHeader>, String> {
    if uids.is_empty() {
        return Ok(vec![]);
    }
    log::debug!("[imap_fetch_and_store: folder={folder} uids={}", uids.len());

    let _permit = sync_semaphore.semaphore.acquire().await
        .map_err(|e| format!("semaphore acquire: {e}"))?;

    let uid_set: String = uids
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(",");

    // Fetch full messages (body_html + body_text) from IMAP.
    let fetch_result: ImapFetchResult = if pool.needs_raw_fetch(&config).await {
        log::debug!("[imap_fetch_and_store] server already confirmed raw-fetch-only, skipping async-imap attempt for folder {folder}");
        imap_client::raw_fetch_messages(&config, &folder, &uid_set).await?
    } else {
        let (mut session, key) = pool.acquire(&config).await?;
        match imap_client::fetch_messages(&mut session, &folder, &uid_set, &crate::imap::auth_results::AuthTrust::from_config(&config)).await {
            Ok(r) => {
                pool.release(key, session).await;
                r
            }
            Err(e) if e.starts_with("ASYNC_IMAP_EMPTY:") => {
                log::info!("imap_fetch_and_store: raw TCP fallback for {folder}");
                pool.mark_raw_fetch_only(&config).await;
                imap_client::raw_fetch_messages(&config, &folder, &uid_set).await?
            }
            Err(e) => return Err(e),
        }
    };

    // Open rusqlite — WAL mode means no conflict with the Tauri SQL plugin reader pool.
    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");
    let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    
    // Phase 2: SQLite Sink Optimization
    conn.execute_batch(
        "PRAGMA cache_size = -2000; \
         PRAGMA journal_mode = WAL; \
         PRAGMA synchronous = NORMAL;"
    ).map_err(|e| e.to_string())?;

    // Load tombstones for this folder (deleted messages we must not re-import).
    // Keep stmt alive until after collect() so the borrow on conn is released cleanly.
    let mut tombstone_stmt = conn
        .prepare("SELECT uid FROM deleted_imap_uids WHERE account_id = ?1 AND folder_path = ?2")
        .map_err(|e| e.to_string())?;
    let tombstones: std::collections::HashSet<u32> = tombstone_stmt
        .query_map(rusqlite::params![account_id, folder], |r| r.get::<_, u32>(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    drop(tombstone_stmt);

    // Server UIDs already represented by a local draft row under a DIFFERENT id.
    // The composer keeps one stable-UUID row per draft and stamps it with the
    // coordinates of its latest autosave copy (`draftAutoSave.saveServer`), but not
    // with that copy's Message-ID — so Filter 2 can't recognise the copy. When the
    // sync fetched it after the APPEND continuation had already run, it was stored
    // as a SECOND draft in its own thread; the send-time purge only sweeps the
    // composer's thread, so the copy sat in Drafts next to the sent mail until the
    // post-send server delete (~95 s for a 10 MB DavMail send, 2026-11-09).
    // A UID is unique within a folder: a row already carrying these coordinates IS
    // this server message. Scoped to drafts — every other row's id is derived from
    // its coordinates and is handled by the ON CONFLICT path below.
    let draft_coord_uids = load_draft_coord_uids(&conn, &account_id, &folder)?;

    // Load existing RFC message IDs for this batch to detect cross-folder duplicates.
    let rfc_ids_in_batch: Vec<String> = fetch_result
        .messages
        .iter()
        .filter_map(|m| m.message_id.clone())
        .collect();
    let existing_rfc_ids: std::collections::HashSet<String> = if rfc_ids_in_batch.is_empty() {
        std::collections::HashSet::new()
    } else {
        let placeholders = (2..=rfc_ids_in_batch.len() + 1)
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT message_id_header FROM messages \
             WHERE account_id = ?1 AND message_id_header IN ({placeholders})"
        );
        let mut rfc_stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut params: Vec<rusqlite::types::Value> =
            vec![rusqlite::types::Value::Text(account_id.clone())];
        for id in &rfc_ids_in_batch {
            params.push(rusqlite::types::Value::Text(id.clone()));
        }
        let result: std::collections::HashSet<String> = rfc_stmt
            .query_map(rusqlite::params_from_iter(params.iter()), |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        drop(rfc_stmt);
        result
    };

    let mut headers: Vec<ImapSyncHeader> = Vec::with_capacity(fetch_result.messages.len());

    // RFC Message-IDs stored earlier in THIS batch. `existing_rfc_ids` is a snapshot
    // taken before the loop, so when both copies of a DavMail/Exchange sent message
    // (same Message-ID, two UIDs) arrive in the same fetch, neither is in the DB yet
    // and both would be inserted. Tracking what we've already stored this batch lets
    // Filter 2 collapse the second copy just like a cross-cycle duplicate.
    let mut seen_rfc_ids_in_batch: std::collections::HashSet<String> =
        std::collections::HashSet::new();

    conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;

    for msg in fetch_result.messages.into_iter() {
        // Filter 1: tombstone
        if tombstones.contains(&msg.uid) {
            continue;
        }
        // Filter 1b: the composer's own draft row already stands for this server copy.
        if draft_coord_uids.contains(&msg.uid) {
            continue;
        }

        // DavMail/Exchange don't reliably return the \Draft flag on re-fetch, so a
        // leftover server draft in the Drafts folder comes back with is_draft=false.
        // Trust the folder mapping instead: anything synced from the Drafts folder
        // (label_id == "DRAFT") IS a draft. Without this, such rows land with
        // is_draft=0 and leak into the thread reading pane (which shows is_draft=0),
        // showing a sent reply twice (once as Sent, once as the un-cleaned draft copy).
        let is_draft = msg.is_draft || label_id == "DRAFT";
        let is_read = msg.is_read || is_draft || label_id == "TRASH";
        let is_trashed = label_id == "TRASH";
        let snippet = msg.snippet.unwrap_or_default();
        let has_attachments = msg.attachments.iter().any(|a| {
            !a.is_inline
                && a.content_id.is_none()
                && !matches!(
                    a.mime_type.as_str(),
                    "application/pkcs7-signature"
                        | "application/pgp-signature"
                        | "application/pkcs7-mime"
                        | "application/x-pkcs7-signature"
                        | "application/x-pkcs7-mime"
                        | "application/pgp-encrypted"
                        | "application/pgp-keys"
                )
        });
        let local_id = format!("imap-{account_id}-{}-{}", msg.folder, msg.uid);
        // Messages with no Message-ID header (thousands on Exchange/DavMail) get a
        // CONTENT-derived identity, never a UID-derived one: a UID renumber or folder
        // move used to mint a brand-new id, which defeated the dedup below (duplicate
        // rows) and re-keyed the JWZ thread (orphaning tasks linked to it).
        let rfc_id_for_header = msg.message_id.clone().unwrap_or_else(|| {
            crate::imap::synthetic_id::synthetic_message_id(
                msg.date,
                msg.from_address.as_deref(),
                msg.to_addresses.as_deref(),
                msg.subject.as_deref(),
                msg.raw_size,
            )
        });

        // Filter 2: dedup by RFC message ID (message already stored — in another
        // folder, an earlier sync cycle, or earlier in this same batch).
        // Dedup keys on rfc_id_for_header, so messages WITHOUT a Message-ID header are
        // deduplicated too — previously they never matched (their id embedded the UID)
        // and every renumber left a second copy behind.
        let stored = if existing_rfc_ids.contains(&rfc_id_for_header)
            || seen_rfc_ids_in_batch.contains(&rfc_id_for_header)
        {
            // Same-folder UID renumber: server replaced the appended copy (old UID) with the
            // SMTP auto-saved copy (new UID). Update the existing row's imap_uid so that
            // reconcileDeletedMessages finds the message on the server and does NOT delete it.
            // Only ever move the row FORWARD (imap_uid < new uid): a genuine renumber always
            // assigns a higher UID (RFC 3501 monotonicity). Exchange/DavMail can keep BOTH
            // copies alive in the folder; an unconditional update made the row's imap_uid
            // ping-pong between the two UIDs, so the reconcile saw the "other" UID as missing
            // and re-downloaded the full body every cycle, forever. With the monotonic guard
            // the lower UID stays unstored and gets skip-listed as 'duplicate' instead.
            //
            // NULL-coords adoption: a sent message saved locally when the APPEND returned
            // no APPENDUID (DavMail, uid=0) has imap_uid/imap_folder NULL. Adopt the real
            // server coordinates from the first import of that Message-ID so the row stops
            // being an orphan placeholder. Draft rows (stable-UUID local drafts, coords
            // managed by draftAutoSave) are excluded via is_draft = 0.
            {
                let rfc_id = &rfc_id_for_header;
                // send_unconfirmed is cleared alongside the coordinates: the server
                // just served this Message-ID, which is the proof the send warning
                // was waiting for.
                conn.execute(
                    "UPDATE messages SET imap_uid = ?1, imap_folder = ?2, send_unconfirmed = 0 \
                     WHERE account_id = ?3 AND message_id_header = ?4 \
                       AND ((imap_uid IS NULL AND is_draft = 0) \
                            OR (imap_folder = ?2 AND imap_uid < ?1))",
                    rusqlite::params![msg.uid, msg.folder, account_id, rfc_id],
                )
                .map_err(|e| format!("uid update for dup uid {}: {e}", msg.uid))?;

                // Trash restore: the incoming copy is a live (non-trash) folder copy for a
                // Message-ID currently stored ONLY as a trashed row — e.g. the user restored
                // the mail from Trash → INBOX in another client, or emptied Trash and the
                // message resurfaced in a live folder. Without this, Filter 2 keeps the stale
                // trashed row and skip-lists the live copy as a 'duplicate' forever, so the
                // restore never becomes visible in Melo (is_trashed stays 1, no INBOX label).
                // Adopt the live coordinates and clear is_trashed so the row moves back into
                // the live folder. Guarded on is_trashed = 1 (existing row) so a Trash copy
                // that arrives AFTER a live copy within the same batch can never re-trash it.
                if !is_trashed {
                    conn.execute(
                        "UPDATE messages SET imap_uid = ?1, imap_folder = ?2, is_trashed = 0 \
                         WHERE account_id = ?3 AND message_id_header = ?4 \
                           AND is_trashed = 1 AND is_draft = 0",
                        rusqlite::params![msg.uid, msg.folder, account_id, rfc_id],
                    )
                    .map_err(|e| format!("trash-restore adopt for uid {}: {e}", msg.uid))?;
                }
            }
            false // duplicate — return header so TypeScript can accumulate cross-folder labels
        } else {
            // Filter 3: date cutoff (cutoff_date is Unix seconds from TS; msg.date is ms)
            if cutoff_date > 0 && msg.date > 0 && msg.date < cutoff_date * 1000 {
                false
            } else {
                // Write placeholder thread (thread_id = local_id; updated by imap_store_threads)
                conn.execute(
                    "INSERT INTO threads \
                     (id, account_id, subject, snippet, last_message_at, message_count, \
                      is_read, is_starred, is_important, has_attachments) \
                     VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, 0, ?8) \
                     ON CONFLICT(account_id, id) DO UPDATE SET \
                       subject=?3, snippet=?4, last_message_at=?5, \
                       is_read=MAX(threads.is_read, ?6), is_starred=?7, has_attachments=?8",
                    rusqlite::params![
                        local_id,
                        account_id,
                        msg.subject,
                        snippet,
                        msg.date,
                        is_read as i32,
                        msg.is_starred as i32,
                        has_attachments as i32,
                    ],
                )
                .map_err(|e| format!("thread insert uid {}: {e}", msg.uid))?;

                // Write message with body_html + body_text directly (no IPC, no BodyCache)
                conn.execute(
                    "INSERT INTO messages \
                     (id, account_id, thread_id, from_address, from_name, to_addresses, \
                      cc_addresses, bcc_addresses, reply_to, subject, snippet, date, is_read, \
                      is_starred, body_html, body_text, body_cached, raw_size, internal_date, \
                      list_unsubscribe, list_unsubscribe_post, auth_results, message_id_header, \
                      references_header, in_reply_to_header, imap_uid, imap_folder, is_trashed, \
                      is_draft) \
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,\
                             ?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29) \
                     ON CONFLICT(account_id, id) DO UPDATE SET \
                       from_address=?4, from_name=?5, to_addresses=?6, cc_addresses=?7, \
                       bcc_addresses=?8, reply_to=?9, subject=?10, snippet=?11, date=?12, \
                       is_read=MAX(messages.is_read, ?13), is_starred=?14, \
                       body_html=COALESCE(?15, body_html), \
                       body_text=COALESCE(?16, body_text), \
                       body_cached=CASE WHEN ?15 IS NOT NULL THEN 1 ELSE body_cached END, \
                       raw_size=?18, internal_date=?19, list_unsubscribe=?20, \
                       list_unsubscribe_post=?21, auth_results=?22, \
                       message_id_header=COALESCE(?23, message_id_header), \
                       references_header=COALESCE(?24, references_header), \
                       in_reply_to_header=COALESCE(?25, in_reply_to_header), \
                       imap_uid=COALESCE(?26, imap_uid), \
                       imap_folder=COALESCE(?27, imap_folder), \
                       is_trashed=?28, \
                       is_draft=?29",
                    rusqlite::params![
                        local_id,
                        account_id,
                        local_id, // placeholder thread_id
                        msg.from_address,
                        msg.from_name,
                        msg.to_addresses,
                        msg.cc_addresses,
                        msg.bcc_addresses,
                        msg.reply_to,
                        msg.subject,
                        snippet,
                        msg.date,
                        is_read as i32,
                        msg.is_starred as i32,
                        msg.body_html,
                        msg.body_text,
                        msg.body_html.is_some() as i32,
                        msg.raw_size,
                        msg.date, // internal_date = date for IMAP
                        msg.list_unsubscribe,
                        msg.list_unsubscribe_post,
                        msg.auth_results,
                        rfc_id_for_header,
                        msg.references,
                        msg.in_reply_to,
                        msg.uid,
                        msg.folder,
                        is_trashed as i32,
                        is_draft as i32,
                    ],
                )
                .map_err(|e| format!("message insert uid {}: {e}", msg.uid))?;

                // Write attachments
                for att in msg.attachments {
                    let att_id = format!("{local_id}_{}", att.part_id);
                    conn.execute(
                        "INSERT INTO attachments \
                         (id, message_id, account_id, filename, mime_type, size, \
                          gmail_attachment_id, imap_part_id, content_id, is_inline) \
                         VALUES (?1,?2,?3,?4,?5,?6,NULL,?7,?8,?9) \
                         ON CONFLICT(id) DO UPDATE SET \
                           filename=?4, mime_type=?5, size=?6, \
                           imap_part_id=?7, content_id=?8, is_inline=?9",
                        rusqlite::params![
                            att_id,
                            local_id,
                            account_id,
                            att.filename,
                            att.mime_type,
                            att.size,
                            att.part_id,
                            att.content_id,
                            att.is_inline as i32,
                        ],
                    )
                    .map_err(|e| format!("attachment insert uid {}: {e}", msg.uid))?;
                }
                // Record the stored Message-ID so a second copy of the same message
                // later in this batch is caught by Filter 2 above.
                seen_rfc_ids_in_batch.insert(rfc_id_for_header.clone());
                true
            }
        };

        headers.push(ImapSyncHeader {
            local_id,
            uid: msg.uid,
            message_id: rfc_id_for_header.into(),
            in_reply_to: msg.in_reply_to,
            references: msg.references,
            subject: msg.subject,
            date: msg.date,
            label_id: label_id.clone(),
            is_read,
            is_starred: msg.is_starred,
            is_draft,
            has_attachments,
            snippet,
            from_address: msg.from_address,
            from_name: msg.from_name,
            stored,
        });
    }

    conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;

    log::debug!(
        "[imap_fetch_and_store] folder={folder} uids={} stored={} account={account_id}",
        uids.len(),
        headers.iter().filter(|h| h.stored).count(),
    );

    Ok(headers)
}

/// Finalize threads after JWZ threading in TypeScript.
/// Writes final thread records, thread_labels, and message thread_id updates via rusqlite.
/// Also cleans up placeholder threads that are no longer the canonical thread ID.
/// Receives pre-computed aggregate values — no SQL aggregate queries needed.
#[tauri::command]
pub async fn imap_store_threads(
    app: tauri::AppHandle,
    account_id: String,
    thread_updates: Vec<ImapThreadUpdate>,
    // all_local_ids: all local_ids created as placeholder threads (to detect orphans)
    all_local_ids: Vec<String>,
) -> Result<u32, String> {
    if thread_updates.is_empty() {
        return Ok(0);
    }

    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");
    let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    // Phase 2: SQLite Sink Optimization
    conn.execute_batch(
        "PRAGMA cache_size = -2000; \
         PRAGMA journal_mode = WAL; \
         PRAGMA synchronous = NORMAL;"
    ).map_err(|e| e.to_string())?;

    let final_thread_ids: std::collections::HashSet<&str> =
        thread_updates.iter().map(|u| u.thread_id.as_str()).collect();

    conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;

    let mut stored = 0u32;
    for update in &thread_updates {
        // Upsert final thread record with pre-computed aggregate values
        conn.execute(
            "INSERT INTO threads \
             (id, account_id, subject, snippet, last_message_at, message_count, \
              is_read, is_starred, is_important, has_attachments) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9) \
             ON CONFLICT(account_id, id) DO UPDATE SET \
               subject=?3, snippet=?4, last_message_at=?5, message_count=?6, \
               is_read=MIN(threads.is_read, ?7), is_starred=?8, has_attachments=?9",
            rusqlite::params![
                update.thread_id,
                account_id,
                update.subject,
                update.snippet,
                update.last_message_at,
                update.message_ids.len() as i64,
                update.is_read as i32,
                update.is_starred as i32,
                update.has_attachments as i32,
            ],
        )
        .map_err(|e| e.to_string())?;

        // Replace thread_labels — preserve user labels (those in user_labels table)
        conn.execute(
            "DELETE FROM thread_labels \
             WHERE account_id = ?1 AND thread_id = ?2 \
               AND label_id NOT IN (SELECT id FROM user_labels WHERE account_id = ?1)",
            rusqlite::params![account_id, update.thread_id],
        )
        .map_err(|e| e.to_string())?;
        for label_id in &update.label_ids {
            conn.execute(
                "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) \
                 VALUES (?1, ?2, ?3)",
                rusqlite::params![account_id, update.thread_id, label_id],
            )
            .map_err(|e| e.to_string())?;
        }

        // Update thread_id on all member messages
        for msg_id in &update.message_ids {
            conn.execute(
                "UPDATE messages SET thread_id = ?1 WHERE account_id = ?2 AND id = ?3",
                rusqlite::params![update.thread_id, account_id, msg_id],
            )
            .map_err(|e| e.to_string())?;
        }

        // Recalculate message_count from the actual messages table so that merging a
        // forward/reply into an existing thread doesn't reset the count to 1.
        // Exclude drafts (is_draft = 1) to match the UI query filter.
        conn.execute(
            "UPDATE threads SET message_count = \
             (SELECT COUNT(*) FROM messages WHERE account_id = ?1 AND thread_id = ?2 AND is_draft = 0) \
             WHERE account_id = ?1 AND id = ?2",
            rusqlite::params![account_id, update.thread_id],
        )
        .map_err(|e| e.to_string())?;

        // Recompute last_message_at/snippet authoritatively from the messages
        // table. update.last_message_at comes from buildThreadUpdates, which only
        // sees the headers stored in THIS batch (`h.stored`): a thread that gained
        // a reply already stored by an earlier batch would have its date pushed
        // BACK to an older member, so the thread never bubbles up in the list and
        // the new mail reads as missing. The reverse case (a deleted draft leaving
        // a future date) is corrected here too. Trashed messages excluded, same
        // semantics as recalculateThreadStats.
        conn.execute(
            "UPDATE threads SET \
               last_message_at = COALESCE((SELECT MAX(date) FROM messages \
                 WHERE account_id = ?1 AND thread_id = ?2 AND is_trashed = 0), last_message_at), \
               snippet = COALESCE((SELECT snippet FROM messages \
                 WHERE account_id = ?1 AND thread_id = ?2 AND is_draft = 0 AND is_trashed = 0 \
                 ORDER BY date DESC LIMIT 1), snippet) \
             WHERE account_id = ?1 AND id = ?2",
            rusqlite::params![account_id, update.thread_id],
        )
        .map_err(|e| e.to_string())?;

        // Recompute is_read authoritatively from the messages table, excluding
        // drafts and trashed messages (same semantics as recalculateThreadStats).
        // The MIN() in the upsert above is only a provisional value: update.is_read
        // is computed by the caller from a possibly partial message set, and an
        // unread message sitting in Trash must never mark the thread unread —
        // that renders a trashed mail as "to read" in the Inbox list.
        conn.execute(
            "UPDATE threads SET is_read = COALESCE( \
               (SELECT MIN(is_read) FROM messages \
                WHERE account_id = ?1 AND thread_id = ?2 AND is_draft = 0 AND is_trashed = 0), 1) \
             WHERE account_id = ?1 AND id = ?2",
            rusqlite::params![account_id, update.thread_id],
        )
        .map_err(|e| e.to_string())?;

        // Keep the UNREAD pseudo-label consistent with the recomputed state.
        conn.execute(
            "DELETE FROM thread_labels WHERE account_id = ?1 AND thread_id = ?2 AND label_id = 'UNREAD' \
             AND NOT EXISTS (SELECT 1 FROM messages \
                             WHERE account_id = ?1 AND thread_id = ?2 \
                               AND is_read = 0 AND is_draft = 0 AND is_trashed = 0)",
            rusqlite::params![account_id, update.thread_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) \
             SELECT ?1, ?2, 'UNREAD' \
             WHERE EXISTS (SELECT 1 FROM messages \
                           WHERE account_id = ?1 AND thread_id = ?2 \
                             AND is_read = 0 AND is_draft = 0 AND is_trashed = 0)",
            rusqlite::params![account_id, update.thread_id],
        )
        .map_err(|e| e.to_string())?;

        stored += 1;
    }

    // Delete orphaned placeholder threads (placeholder_id = message_id, but that message
    // now belongs to a different thread after JWZ merging).
    // Also drop their thread_labels — leaving them creates phantom rows that contribute
    // to wrong sidebar counts and can resurrect the fragmented thread if a stale
    // thread_id ever gets re-referenced.
    for local_id in &all_local_ids {
        if !final_thread_ids.contains(local_id.as_str()) {
            let deleted = conn
                .execute(
                    "DELETE FROM threads \
                     WHERE account_id = ?1 AND id = ?2 \
                     AND NOT EXISTS \
                       (SELECT 1 FROM messages WHERE account_id = ?1 AND thread_id = ?2)",
                    rusqlite::params![account_id, local_id],
                )
                .map_err(|e| e.to_string())?;
            if deleted > 0 {
                conn.execute(
                    "DELETE FROM thread_labels WHERE account_id = ?1 AND thread_id = ?2",
                    rusqlite::params![account_id, local_id],
                )
                .map_err(|e| e.to_string())?;
            } else {
                // The source thread survives: it lost SOME messages to the merge target
                // but still owns others. Its aggregates were computed when it still held
                // the moved messages, so without this recompute it keeps their
                // last_message_at/snippet/message_count — the thread list then shows two
                // rows with the same date and the same preview text, as if one message
                // had been filed into two conversations. Same semantics as
                // recalculateThreadStats (drafts/trashed excluded), except `subject`,
                // which follows buildThreadUpdates and comes from the oldest message.
                conn.execute(
                    "UPDATE threads SET \
                       message_count = (SELECT COUNT(*) FROM messages \
                         WHERE account_id = ?1 AND thread_id = ?2 AND is_draft = 0 AND is_trashed = 0), \
                       last_message_at = COALESCE((SELECT MAX(date) FROM messages \
                         WHERE account_id = ?1 AND thread_id = ?2 AND is_trashed = 0), last_message_at), \
                       snippet = COALESCE((SELECT snippet FROM messages \
                         WHERE account_id = ?1 AND thread_id = ?2 AND is_draft = 0 AND is_trashed = 0 \
                         ORDER BY date DESC LIMIT 1), snippet), \
                       subject = COALESCE((SELECT subject FROM messages \
                         WHERE account_id = ?1 AND thread_id = ?2 AND is_draft = 0 AND is_trashed = 0 \
                         ORDER BY date ASC LIMIT 1), subject), \
                       is_read = COALESCE((SELECT MIN(is_read) FROM messages \
                         WHERE account_id = ?1 AND thread_id = ?2 AND is_draft = 0 AND is_trashed = 0), 1), \
                       is_starred = COALESCE((SELECT MAX(is_starred) FROM messages \
                         WHERE account_id = ?1 AND thread_id = ?2 AND is_trashed = 0), 0), \
                       has_attachments = CASE WHEN EXISTS (SELECT 1 FROM attachments a \
                         JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id \
                         WHERE m.account_id = ?1 AND m.thread_id = ?2 AND m.is_trashed = 0 \
                           AND a.is_inline = 0 AND a.content_id IS NULL) THEN 1 ELSE 0 END \
                     WHERE account_id = ?1 AND id = ?2",
                    rusqlite::params![account_id, local_id],
                )
                .map_err(|e| e.to_string())?;

                // Keep the UNREAD pseudo-label in step with the recomputed is_read.
                conn.execute(
                    "DELETE FROM thread_labels WHERE account_id = ?1 AND thread_id = ?2 AND label_id = 'UNREAD' \
                     AND NOT EXISTS (SELECT 1 FROM messages \
                                     WHERE account_id = ?1 AND thread_id = ?2 \
                                       AND is_read = 0 AND is_draft = 0 AND is_trashed = 0)",
                    rusqlite::params![account_id, local_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }

    conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;

    log::debug!(
        "[imap_store_threads] stored={stored} threads for account={account_id}"
    );

    Ok(stored)
}

// ---------- Gmail zero-IPC store command ----------

/// Write a complete Gmail thread (messages + attachments + labels) directly to SQLite
/// via rusqlite — no Tauri SQL plugin (WebKit IPC) involved.
/// Bodies are written Rust → SQLite without ever touching the WebKit heap.
/// Returns a tiny acknowledgement; TypeScript handles categorisation separately.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri IPC signature — each param is a named invoke() arg
pub async fn gmail_store_thread(
    app: tauri::AppHandle,
    account_id: String,
    thread_id: String,
    subject: Option<String>,
    snippet: Option<String>,
    last_message_at: i64,
    message_count: u32,
    is_read: bool,
    is_starred: bool,
    is_important: bool,
    has_attachments: bool,
    label_ids: Vec<String>,
    messages: Vec<GmailMessage>,
    attachments: Vec<GmailAttachment>,
) -> Result<GmailStoredHeader, String> {
    log::debug!("[gmail_store_thread: thread={thread_id} msgs={}", messages.len());
    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");
    let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    // Phase 2: SQLite Sink Optimization
    conn.execute_batch(
        "PRAGMA cache_size = -2000; \
         PRAGMA journal_mode = WAL; \
         PRAGMA synchronous = NORMAL;"
    ).map_err(|e| e.to_string())?;

    conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;

    // 1. Upsert thread row
    conn.execute(
        "INSERT INTO threads \
         (id, account_id, subject, snippet, last_message_at, message_count, \
          is_read, is_starred, is_important, has_attachments) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) \
         ON CONFLICT(account_id, id) DO UPDATE SET \
           subject=?3, snippet=?4, last_message_at=?5, message_count=?6, \
           is_read=?7, is_starred=?8, is_important=?9, has_attachments=?10",
        rusqlite::params![
            thread_id,
            account_id,
            subject,
            snippet,
            last_message_at,
            message_count,
            is_read as i32,
            is_starred as i32,
            is_important as i32,
            has_attachments as i32,
        ],
    )
    .map_err(|e| e.to_string())?;

    // 2. Replace thread_labels atomically — preserve user labels
    conn.execute(
        "DELETE FROM thread_labels \
         WHERE account_id=?1 AND thread_id=?2 \
           AND label_id NOT IN (SELECT id FROM user_labels WHERE account_id=?1)",
        rusqlite::params![account_id, thread_id],
    )
    .map_err(|e| e.to_string())?;

    for label_id in &label_ids {
        conn.execute(
            "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) \
             VALUES (?1,?2,?3)",
            rusqlite::params![account_id, thread_id, label_id],
        )
        .map_err(|e| e.to_string())?;
    }

    // 3. Upsert messages (bodies go straight to SQLite — never cross WebKit)
    for msg in &messages {
        let body_cached = if msg.body_html.is_some() { 1i32 } else { 0 };
        let gmail_label_ids_json = msg.label_ids.as_ref().map(|ids| {
            serde_json::to_string(ids).unwrap_or_else(|_| "[]".to_string())
        });
        let is_trashed = msg.label_ids.as_ref()
            .map(|ids| ids.iter().any(|id| id == "TRASH") as i32)
            .unwrap_or(0);
        // A server draft carries the DRAFT label. Without is_draft=1 it renders
        // in the reading pane as a sent reply — and the thread's SENT label
        // (from earlier messages) lists it under Sent, though it never left.
        let is_draft = msg.label_ids.as_ref()
            .map(|ids| ids.iter().any(|id| id == "DRAFT") as i32)
            .unwrap_or(0);
        conn.execute(
            "INSERT INTO messages \
             (id, account_id, thread_id, from_address, from_name, to_addresses, \
              cc_addresses, bcc_addresses, reply_to, subject, snippet, date, \
              is_read, is_starred, body_html, body_text, body_cached, raw_size, \
              internal_date, list_unsubscribe, list_unsubscribe_post, auth_results, \
              message_id_header, references_header, in_reply_to_header, imap_uid, imap_folder, \
              gmail_label_ids, is_trashed, is_draft) \
             VALUES \
             (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,NULL,NULL,?26,?27,?28) \
             ON CONFLICT(account_id, id) DO UPDATE SET \
               from_address=?4, from_name=?5, to_addresses=?6, cc_addresses=?7, \
               bcc_addresses=?8, reply_to=?9, subject=?10, snippet=?11, \
               date=?12, is_read=?13, is_starred=?14, \
               body_html=COALESCE(?15, body_html), body_text=COALESCE(?16, body_text), \
               body_cached=CASE WHEN ?15 IS NOT NULL THEN 1 ELSE body_cached END, \
               raw_size=?18, internal_date=?19, list_unsubscribe=?20, \
               list_unsubscribe_post=?21, auth_results=?22, \
               message_id_header=COALESCE(?23, message_id_header), \
               references_header=COALESCE(?24, references_header), \
               in_reply_to_header=COALESCE(?25, in_reply_to_header), \
               gmail_label_ids=COALESCE(?26, gmail_label_ids), \
               is_trashed=?27, is_draft=?28",
            rusqlite::params![
                msg.id,
                account_id,
                thread_id,
                msg.from_address,
                msg.from_name,
                msg.to_addresses,
                msg.cc_addresses,
                msg.bcc_addresses,
                msg.reply_to,
                msg.subject,
                msg.snippet,
                msg.date,
                msg.is_read as i32,
                msg.is_starred as i32,
                msg.body_html,
                msg.body_text,
                body_cached,
                msg.raw_size.map(|v| v as i64),
                msg.internal_date,
                msg.list_unsubscribe,
                msg.list_unsubscribe_post,
                msg.auth_results,
                msg.message_id_header,
                msg.references_header,
                msg.in_reply_to_header,
                gmail_label_ids_json,
                is_trashed,
                is_draft,
            ],
        )
        .map_err(|e| e.to_string())?;
    }

    // 4. Attachments: each stored message's set replaces its old rows
    store_gmail_attachments(&conn, &account_id, &attachments)?;

    conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;

    Ok(GmailStoredHeader {
        thread_id,
        message_count: messages.len() as u32,
    })
}

// ---------- IMAP IDLE commands ----------

#[tauri::command]
pub async fn imap_idle_start(
    app: tauri::AppHandle,
    registry: tauri::State<'_, Arc<ImapIdleRegistry>>,
    account_id: String,
    folder: String,
    config: ImapConfig,
) -> Result<(), String> {
    registry
        .inner()
        .clone()
        .start(app, account_id, folder, config)
        .await
}

#[tauri::command]
pub async fn imap_idle_stop(
    registry: tauri::State<'_, Arc<ImapIdleRegistry>>,
    account_id: String,
    folder: String,
) -> Result<(), String> {
    registry.stop(&account_id, &folder).await;
    Ok(())
}

#[tauri::command]
pub async fn imap_idle_stop_account(
    registry: tauri::State<'_, Arc<ImapIdleRegistry>>,
    account_id: String,
) -> Result<(), String> {
    registry.stop_all_for_account(&account_id).await;
    Ok(())
}

#[tauri::command]
pub async fn imap_idle_stop_all(
    registry: tauri::State<'_, Arc<ImapIdleRegistry>>,
) -> Result<(), String> {
    registry.stop_all().await;
    Ok(())
}

#[tauri::command]
pub async fn imap_idle_list(
    registry: tauri::State<'_, Arc<ImapIdleRegistry>>,
) -> Result<Vec<String>, String> {
    Ok(registry.list_active().await)
}

// ---------- SMTP commands ----------

#[tauri::command]
pub async fn smtp_send_email(
    config: SmtpConfig,
    raw_email: String,
) -> Result<SmtpSendResult, String> {
    smtp_client::send_raw_email(&config, &raw_email).await
}

#[tauri::command]
pub async fn smtp_test_connection(config: SmtpConfig) -> Result<SmtpSendResult, String> {
    smtp_client::test_connection(&config).await
}

// ---------- Atomic DB transactions ----------

/// One statement of an atomic batch. `sql` uses `?1`-style positional
/// placeholders; params support string / number / bool / null JSON values.
#[derive(serde::Deserialize)]
pub struct BatchStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<serde_json::Value>,
}

fn json_to_sql_value(v: &serde_json::Value) -> Result<rusqlite::types::Value, String> {
    use rusqlite::types::Value as SqlValue;
    Ok(match v {
        serde_json::Value::Null => SqlValue::Null,
        serde_json::Value::Bool(b) => SqlValue::Integer(if *b { 1 } else { 0 }),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqlValue::Real(f)
            } else {
                return Err(format!("unsupported number param: {n}"));
            }
        }
        serde_json::Value::String(s) => SqlValue::Text(s.clone()),
        other => return Err(format!("unsupported param type: {other}")),
    })
}

/// Execute a batch of SQL statements inside ONE real SQLite transaction.
///
/// The tauri-plugin-sql pool cannot guarantee BEGIN/COMMIT land on the same
/// pooled connection, so multi-statement writes from TypeScript are not atomic
/// (a crash mid-sequence leaves partial state — orphaned thread rows, stale
/// counts). This command opens a dedicated rusqlite connection (safe alongside
/// the plugin pool thanks to WAL) and commits all-or-nothing.
#[tauri::command]
pub async fn db_execute_transaction(
    app: tauri::AppHandle,
    statements: Vec<BatchStatement>,
) -> Result<u64, String> {
    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");

    // rusqlite is synchronous — keep it off the async runtime threads.
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_secs(10))
            .map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut affected: u64 = 0;
        for stmt in &statements {
            let params = stmt
                .params
                .iter()
                .map(json_to_sql_value)
                .collect::<Result<Vec<_>, String>>()?;
            let n = tx
                .execute(&stmt.sql, rusqlite::params_from_iter(params.iter()))
                .map_err(|e| format!("SQL error in `{}`: {e}", stmt.sql))?;
            affected += n as u64;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(affected)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- DB maintenance (VACUUM / ANALYZE) ----------

#[derive(serde::Serialize)]
pub struct DbStats {
    pub file_size_bytes: u64,
    pub page_count: u64,
    pub page_size: u64,
    pub freelist_count: u64,
    pub freelist_bytes: u64,
}

/// Point-in-time size/fragmentation snapshot, shown in Settings before the
/// user decides whether a VACUUM is worth the disk-space cost.
#[tauri::command]
pub async fn db_get_stats(app: tauri::AppHandle) -> Result<DbStats, String> {
    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");

    tauri::async_runtime::spawn_blocking(move || {
        let file_size_bytes = std::fs::metadata(&db_path).map_err(|e| e.to_string())?.len();
        let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_secs(10))
            .map_err(|e| e.to_string())?;
        let page_count: u64 = conn
            .query_row("PRAGMA page_count", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let page_size: u64 = conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let freelist_count: u64 = conn
            .query_row("PRAGMA freelist_count", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok(DbStats {
            file_size_bytes,
            page_count,
            page_size,
            freelist_count,
            freelist_bytes: freelist_count * page_size,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Refreshes the query planner's table/index statistics (`sqlite_stat1`).
/// Cheap and non-blocking in practice — safe to run on a schedule, unlike
/// VACUUM which needs sole access to the file.
#[tauri::command]
pub async fn db_run_optimize(app: tauri::AppHandle) -> Result<(), String> {
    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");

    tauri::async_runtime::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_secs(10))
            .map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA optimize;")
            .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
pub struct DbVacuumResult {
    pub file_size_before_bytes: u64,
    pub file_size_after_bytes: u64,
}

/// Rebuilds the DB file to reclaim space left behind by years of message
/// deletes/moves, then refreshes planner stats. Rewrites the whole file
/// (needs up to ~2x its size free on disk) and holds a write lock for the
/// duration, so this is a manual, user-initiated action — never run
/// automatically in the background.
#[tauri::command]
pub async fn db_run_vacuum(app: tauri::AppHandle) -> Result<DbVacuumResult, String> {
    let db_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("melo.db");

    tauri::async_runtime::spawn_blocking(move || {
        let file_size_before_bytes =
            std::fs::metadata(&db_path).map_err(|e| e.to_string())?.len();

        let conn = rusqlite::Connection::open(&db_path).map_err(|e| e.to_string())?;
        // Long timeout: VACUUM waits for the background sync's write lock to
        // free up rather than failing outright on a busy mailbox.
        conn.busy_timeout(std::time::Duration::from_secs(30))
            .map_err(|e| e.to_string())?;
        conn.execute_batch("VACUUM; ANALYZE; PRAGMA optimize;")
            .map_err(|e| e.to_string())?;

        let file_size_after_bytes =
            std::fs::metadata(&db_path).map_err(|e| e.to_string())?.len();
        Ok(DbVacuumResult {
            file_size_before_bytes,
            file_size_after_bytes,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- OS keychain (DB encryption key) ----------

// The keychain entry these commands address is fixed, not chosen by the caller.
// Taking service/account from the webview would turn the commands into a
// generic keychain read/write oracle: anything running in a webview (an XSS in
// rendered mail content, a compromised dependency) could read *any* credential
// this app can reach, and overwrite or delete entries belonging to other
// software. Melo only ever needs this one entry, so it is named here.
const KEYCHAIN_SERVICE: &str = "com.melomail.app";
const KEYCHAIN_ACCOUNT: &str = "melo-db-key";

fn db_key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map_err(|e| e.to_string())
}

/// Read the DB encryption key from the OS keychain.
/// Ok(None) = keychain works but no entry.
#[tauri::command]
pub fn keychain_get_secret() -> Result<Option<String>, String> {
    match db_key_entry()?.get_password() {
        Ok(p) => Ok(Some(p)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn keychain_set_secret(value: String) -> Result<(), String> {
    db_key_entry()?.set_password(&value).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn keychain_delete_secret() -> Result<(), String> {
    match db_key_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
