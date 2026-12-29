//! Trust anchors for the PEC provider check: the CA certificates of the
//! Italian EU Trusted List (TSL-IT).
//!
//! Only services of type `CA/QC` or `CA/PKC` count, whatever their status
//! (validity is checked by date in [`super::chain`]). The extracted
//! certificates are kept as a PEM bundle in `<app_data_dir>/pec/tsl-it-ca.pem`,
//! refreshed when older than 7 days; a failed refresh keeps the cache, and with
//! no cache the snapshot bundled at build time is used.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use base64::Engine as _;
use der::Decode;
use quick_xml::events::Event;
use quick_xml::Reader;
use x509_cert::Certificate;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustAnchors {
    pub certs_der: Vec<Vec<u8>>,
    /// "cache" | "network" | "bundled"
    pub source: &'static str,
}

const TSL_IT_URL: &str = "https://eidas.agid.gov.it/TL/TSL-IT.xml";
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
/// TSL-IT is about 3.3 MB.
const MAX_TSL_BYTES: usize = 32 * 1024 * 1024;
const CACHE_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 3600);
const CACHE_DIR: &str = "pec";
const CACHE_FILE: &str = "tsl-it-ca.pem";

/// The TSL-IT CA certificates extracted when this build was made
/// (`write_bundled_snapshot` test).
const BUNDLED: &[u8] = include_bytes!("../../resources/pec/tsl-it-ca.pem");

const CA_SERVICE_TYPES: [&str; 2] = [
    "http://uri.etsi.org/TrstSvc/Svctype/CA/QC",
    "http://uri.etsi.org/TrstSvc/Svctype/CA/PKC",
];

/// A service description: `ServiceInformation`, or one of its
/// `ServiceHistoryInstance`s (each carries its own type and identity).
#[derive(Default)]
struct ServiceUnit {
    type_id: String,
    certs: Vec<Vec<u8>>,
}

/// The certificates of the CA services of an ETSI TS 119 612 trusted list.
/// Elements are matched by local name (TSL-IT may use a `tsl:` prefix). An
/// error when the document is not well-formed or lists no CA certificate.
pub fn parse_tsl(xml: &[u8]) -> Result<Vec<Vec<u8>>, String> {
    let mut reader = Reader::from_reader(xml);
    let mut stack: Vec<Vec<u8>> = Vec::new();
    let mut unit: Option<ServiceUnit> = None;
    let mut text: Option<Vec<u8>> = None;
    let mut found: Vec<Vec<u8>> = Vec::new();
    let mut saw_root = false;

    loop {
        let event = reader
            .read_event()
            .map_err(|e| format!("TSL not well-formed at {}: {e}", reader.buffer_position()))?;
        match event {
            Event::Start(start) => {
                let name = start.local_name().as_ref().to_vec();
                if stack.is_empty() {
                    if name != b"TrustServiceStatusList" {
                        return Err("not a trusted list".into());
                    }
                    saw_root = true;
                }
                match name.as_slice() {
                    b"ServiceInformation" | b"ServiceHistoryInstance" => {
                        unit = Some(ServiceUnit::default());
                    }
                    b"ServiceTypeIdentifier" | b"X509Certificate" => text = Some(Vec::new()),
                    _ => {}
                }
                stack.push(name);
            }
            Event::Text(chunk) => {
                if let Some(text) = text.as_mut() {
                    text.extend_from_slice(&chunk);
                }
            }
            Event::CData(chunk) => {
                if let Some(text) = text.as_mut() {
                    text.extend_from_slice(&chunk);
                }
            }
            Event::End(end) => {
                stack.pop();
                let in_identity = stack.iter().any(|n| n == b"ServiceDigitalIdentity");
                match end.local_name().as_ref() {
                    b"ServiceTypeIdentifier" => {
                        if let (Some(unit), Some(value)) = (unit.as_mut(), text.take()) {
                            unit.type_id = String::from_utf8_lossy(&value).trim().to_string();
                        }
                    }
                    b"X509Certificate" => {
                        let value = text.take();
                        if let (Some(unit), Some(value), true) = (unit.as_mut(), value, in_identity)
                        {
                            if let Some(der) = decode_certificate(&value) {
                                unit.certs.push(der);
                            }
                        }
                    }
                    b"ServiceInformation" | b"ServiceHistoryInstance" => {
                        if let Some(done) = unit.take() {
                            if CA_SERVICE_TYPES.contains(&done.type_id.as_str()) {
                                for der in done.certs {
                                    if !found.contains(&der) {
                                        found.push(der);
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    if !saw_root || !stack.is_empty() {
        return Err("not a complete trusted list".into());
    }
    if found.is_empty() {
        return Err("no CA certificate in the trusted list".into());
    }
    Ok(found)
}

/// Base64 text (whitespace allowed) holding one DER certificate.
fn decode_certificate(base64_text: &[u8]) -> Option<Vec<u8>> {
    let compact: Vec<u8> = base64_text
        .iter()
        .copied()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(compact)
        .ok()?;
    Certificate::from_der(&der).ok()?;
    Some(der)
}

/// The certificates of a PEM bundle; blocks that are not certificates are skipped.
pub(crate) fn parse_pem(pem: &[u8]) -> Vec<Vec<u8>> {
    const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
    const END: &str = "-----END CERTIFICATE-----";
    let text = String::from_utf8_lossy(pem);
    let mut certs = Vec::new();
    let mut rest = text.as_ref();
    while let Some(start) = rest.find(BEGIN) {
        let after = rest.get(start + BEGIN.len()..).unwrap_or_default();
        let Some(stop) = after.find(END) else {
            break;
        };
        if let Some(der) = after
            .get(..stop)
            .and_then(|b| decode_certificate(b.as_bytes()))
        {
            if !certs.contains(&der) {
                certs.push(der);
            }
        }
        rest = after.get(stop + END.len()..).unwrap_or_default();
    }
    certs
}

fn to_pem(certs: &[Vec<u8>]) -> Vec<u8> {
    let mut out = String::new();
    for der in certs {
        out.push_str("-----BEGIN CERTIFICATE-----\n");
        let encoded = base64::engine::general_purpose::STANDARD.encode(der);
        for line in encoded.as_bytes().chunks(64) {
            out.push_str(&String::from_utf8_lossy(line));
            out.push('\n');
        }
        out.push_str("-----END CERTIFICATE-----\n");
    }
    out.into_bytes()
}

/// Anchors that came from the network are reused this long before the next load.
const RELOAD_AFTER_NETWORK: Duration = CACHE_MAX_AGE;
/// Any other load (fresh cache, or stale cache / bundle after a failed
/// refresh) is reused this long: a failed refresh is not retried sooner, so
/// an unreachable AgID does not delay every verification by the fetch timeout.
const RELOAD_OTHERWISE: Duration = Duration::from_secs(3600);

/// The process-wide copy. Its lock is held for the whole load, so callers
/// that arrive meanwhile wait for that load and share its result.
static ANCHORS: tokio::sync::Mutex<AnchorCache> = tokio::sync::Mutex::const_new(AnchorCache::new());

/// The trust anchors: fresh cache, else TSL-IT from the network (cached),
/// else the stale cache, else the bundled snapshot. `None` = no usable list.
/// Kept in memory (see [`RELOAD_AFTER_NETWORK`], [`RELOAD_OTHERWISE`]).
pub async fn load_anchors(app_data_dir: &Path) -> Option<Arc<TrustAnchors>> {
    let mut cache = ANCHORS.lock().await;
    cache
        .get(app_data_dir, Instant::now(), fetch_tsl, BUNDLED)
        .await
}

/// The uncached load, with the network fetch on or off.
#[cfg(test)]
pub(crate) async fn load_anchors_with(
    app_data_dir: &Path,
    fetch: bool,
    bundled: &[u8],
) -> Option<TrustAnchors> {
    if fetch {
        load_uncached(app_data_dir, Some(fetch_tsl), bundled).await
    } else {
        load_uncached(app_data_dir, None::<fn() -> NoFetch>, bundled).await
    }
}

#[cfg(test)]
type NoFetch = std::future::Ready<Result<Vec<u8>, String>>;

struct AnchorCache {
    entry: Option<CacheEntry>,
}

struct CacheEntry {
    dir: PathBuf,
    anchors: Option<Arc<TrustAnchors>>,
    next_load: Instant,
}

impl AnchorCache {
    const fn new() -> Self {
        Self { entry: None }
    }

    /// The anchors in memory while `now` is before their next load, else a
    /// new load (`fetch` returns the TSL-IT document).
    async fn get<F, Fut>(
        &mut self,
        dir: &Path,
        now: Instant,
        fetch: F,
        bundled: &[u8],
    ) -> Option<Arc<TrustAnchors>>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Vec<u8>, String>>,
    {
        if let Some(entry) = &self.entry {
            if entry.dir == dir && now < entry.next_load {
                return entry.anchors.clone();
            }
        }
        let anchors = load_uncached(dir, Some(fetch), bundled).await.map(Arc::new);
        let from_network = anchors.as_ref().is_some_and(|a| a.source == "network");
        let wait = if from_network {
            RELOAD_AFTER_NETWORK
        } else {
            RELOAD_OTHERWISE
        };
        self.entry = Some(CacheEntry {
            dir: dir.to_path_buf(),
            anchors: anchors.clone(),
            next_load: now + wait,
        });
        anchors
    }
}

/// Runs file IO or parsing off the async workers. `None` if it panicked.
async fn blocking<T, F>(work: F) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tokio::task::spawn_blocking(work).await.ok()
}

async fn load_uncached<F, Fut>(
    app_data_dir: &Path,
    fetch: Option<F>,
    bundled: &[u8],
) -> Option<TrustAnchors>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Vec<u8>, String>>,
{
    let path = cache_path(app_data_dir);
    let cache_file = path.clone();
    let (cached, fresh) = blocking(move || {
        let certs = std::fs::read(&cache_file)
            .ok()
            .map(|pem| parse_pem(&pem))
            .filter(|certs| !certs.is_empty());
        let fresh = certs.is_some() && is_fresh(&cache_file);
        (certs, fresh)
    })
    .await
    .unwrap_or((None, false));

    if let Some(certs) = cached.as_ref().filter(|_| fresh) {
        return Some(TrustAnchors {
            certs_der: certs.clone(),
            source: "cache",
        });
    }
    if let Some(fetch) = fetch {
        let parsed = match fetch().await {
            Ok(body) => blocking(move || parse_tsl(&body))
                .await
                .unwrap_or_else(|| Err("trust list parser failed".into())),
            Err(e) => Err(e),
        };
        match parsed {
            Ok(certs) => {
                let pem = to_pem(&certs);
                let cache_file = path.clone();
                match blocking(move || write_atomically(&cache_file, &pem)).await {
                    Some(Ok(())) => {}
                    Some(Err(e)) => log::warn!(
                        "[pec] cannot cache the trust list at {}: {e}",
                        path.display()
                    ),
                    None => log::warn!("[pec] cannot cache the trust list: writer failed"),
                }
                return Some(TrustAnchors {
                    certs_der: certs,
                    source: "network",
                });
            }
            Err(e) => log::warn!("[pec] trust list refresh failed: {e}"),
        }
    }
    if let Some(certs) = cached {
        return Some(TrustAnchors {
            certs_der: certs,
            source: "cache",
        });
    }
    let bundled = bundled.to_vec();
    let certs = blocking(move || parse_pem(&bundled))
        .await
        .unwrap_or_default();
    if certs.is_empty() {
        log::warn!("[pec] no usable trust list (no cache, bundled snapshot unreadable)");
        return None;
    }
    Some(TrustAnchors {
        certs_der: certs,
        source: "bundled",
    })
}

fn cache_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(CACHE_DIR).join(CACHE_FILE)
}

/// Modified less than 7 days ago (a modification time in the future is not fresh).
fn is_fresh(path: &Path) -> bool {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < CACHE_MAX_AGE)
}

/// The TSL-IT document, as downloaded.
///
/// The TSL itself is not signature-checked (XMLDSig is out of scope), so the
/// TLS connection is its only protection. It is therefore made with rustls and
/// the bundled webpki (Mozilla) roots ONLY, never the OS root store: a
/// TLS-intercepting proxy whose root sits in the OS store could otherwise serve
/// a forged list, inject its own anchor and, with a self-issued
/// "O=Agenzia per l'Italia Digitale" intermediate, defeat the AgID rule.
async fn fetch_tsl() -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .use_rustls_tls()
        // Off first: also drops the native-roots source should a future
        // feature unification enable it for rustls...
        .tls_built_in_root_certs(false)
        // ...then back on for the compiled-in webpki roots alone.
        .tls_built_in_webpki_certs(true)
        .timeout(FETCH_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(TSL_IT_URL)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|e| e.to_string())?;
    if response
        .content_length()
        .is_some_and(|len| len > MAX_TSL_BYTES as u64)
    {
        return Err("trust list too large".into());
    }
    let body = response.bytes().await.map_err(|e| e.to_string())?;
    if body.len() > MAX_TSL_BYTES {
        return Err("trust list too large".into());
    }
    Ok(body.to_vec())
}

/// Writes `bytes` to a temporary file next to `path`, then renames it over
/// `path`: a reader never sees a half-written bundle.
fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("no parent directory"))?;
    std::fs::create_dir_all(dir)?;
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let tmp = dir.join(format!(".{CACHE_FILE}.{}.{nanos}.tmp", std::process::id()));
    let written = std::fs::File::create(&tmp).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    let result = written.and_then(|()| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pec/");
    const TSL_TEST: &[u8] = include_bytes!("../../tests/fixtures/pec/tsl-test.xml");

    fn der(name: &str) -> Vec<u8> {
        let pem = std::fs::read_to_string(format!("{FIXTURES}{name}.pem")).unwrap();
        let body: String = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        base64::engine::general_purpose::STANDARD
            .decode(body)
            .unwrap()
    }

    /// A fresh, empty directory for one test.
    fn tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "melo-pec-trust-{name}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cache_file(dir: &Path) -> PathBuf {
        dir.join("pec").join("tsl-it-ca.pem")
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn subject_cns(certs: &[Vec<u8>]) -> Vec<String> {
        use der::Decode;
        use x509_cert::Certificate;
        certs
            .iter()
            .map(|der| {
                Certificate::from_der(der)
                    .unwrap()
                    .tbs_certificate
                    .subject
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn parse_tsl_keeps_only_ca_services() {
        assert_eq!(parse_tsl(TSL_TEST).unwrap(), vec![der("root-ca")]);
    }

    #[test]
    fn parse_tsl_refuses_a_list_without_ca_certificates() {
        assert!(parse_tsl(b"<html><body>Service unavailable</body></html>").is_err());
        assert!(parse_tsl(b"<not xml").is_err());
    }

    #[test]
    fn pem_round_trip() {
        let certs = vec![der("root-ca"), der("intermediate-ca")];
        assert_eq!(parse_pem(&to_pem(&certs)), certs);
    }

    #[test]
    fn parse_bundled_snapshot_is_nonempty() {
        let certs = parse_pem(BUNDLED);
        assert!(certs.len() > 20, "{} certificates", certs.len());
        assert!(
            subject_cns(&certs)
                .iter()
                .any(|subject| subject.contains("CN=Actalis Authentication Root CA")),
            "no Actalis root"
        );
    }

    #[test]
    fn no_cache_no_network_corrupt_bundle_is_none() {
        let dir = tmp_dir("corrupt");
        assert_eq!(block_on(load_anchors_with(&dir, false, b"<not xml")), None);

        let bundle = to_pem(&parse_tsl(TSL_TEST).unwrap());
        let anchors = block_on(load_anchors_with(&dir, false, &bundle)).unwrap();
        assert_eq!(anchors.source, "bundled");
        assert_eq!(anchors.certs_der, vec![der("root-ca")]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fresh_cache_is_used_before_the_bundle() {
        let dir = tmp_dir("fresh");
        let cached = vec![der("intermediate-ca")];
        write_atomically(&cache_file(&dir), &to_pem(&cached)).unwrap();
        let bundle = to_pem(&[der("root-ca")]);
        let anchors = block_on(load_anchors_with(&dir, true, &bundle)).unwrap();
        assert_eq!(anchors.source, "cache");
        assert_eq!(anchors.certs_der, cached);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stale_cache_is_kept_when_the_refresh_fails() {
        let dir = tmp_dir("stale");
        let cached = vec![der("intermediate-ca")];
        let path = cache_file(&dir);
        write_atomically(&path, &to_pem(&cached)).unwrap();
        let old = SystemTime::now() - Duration::from_secs(30 * 24 * 3600);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old)
            .unwrap();
        assert!(!is_fresh(&path));
        let bundle = to_pem(&[der("root-ca")]);
        let anchors = block_on(load_anchors_with(&dir, false, &bundle)).unwrap();
        assert_eq!(anchors.source, "cache");
        assert_eq!(anchors.certs_der, cached);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn corrupt_cache_falls_back_to_the_bundle() {
        let dir = tmp_dir("corrupt-cache");
        write_atomically(&cache_file(&dir), b"garbage").unwrap();
        let bundle = to_pem(&[der("root-ca")]);
        let anchors = block_on(load_anchors_with(&dir, false, &bundle)).unwrap();
        assert_eq!(anchors.source, "bundled");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn failed_refresh_is_not_retried_within_the_backoff() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tmp_dir("backoff");
        let bundle = to_pem(&[der("root-ca")]);
        let calls = AtomicUsize::new(0);
        let failing = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err::<Vec<u8>, String>("offline".into())
        };
        let mut cache = AnchorCache::new();
        let t0 = Instant::now();

        let first = block_on(cache.get(&dir, t0, failing, &bundle)).unwrap();
        assert_eq!(first.source, "bundled");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let again = block_on(cache.get(&dir, t0 + Duration::from_secs(59 * 60), failing, &bundle));
        assert!(Arc::ptr_eq(&first, &again.unwrap()), "shared, not reloaded");
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "retried within the backoff"
        );

        let later = block_on(cache.get(&dir, t0 + RELOAD_OTHERWISE, failing, &bundle)).unwrap();
        assert_eq!(later.source, "bundled");
        assert_eq!(calls.load(Ordering::SeqCst), 2, "retried after the backoff");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn network_list_is_cached_on_disk_and_in_memory() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tmp_dir("network");
        let calls = AtomicUsize::new(0);
        let serving = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok::<Vec<u8>, String>(TSL_TEST.to_vec())
        };
        let mut cache = AnchorCache::new();
        let t0 = Instant::now();

        let first = block_on(cache.get(&dir, t0, serving, b"")).unwrap();
        assert_eq!(first.source, "network");
        assert_eq!(first.certs_der, vec![der("root-ca")]);
        assert_eq!(
            parse_pem(&std::fs::read(cache_file(&dir)).unwrap()),
            vec![der("root-ca")]
        );
        let day_later = t0 + Duration::from_secs(24 * 3600);
        block_on(cache.get(&dir, day_later, serving, b"")).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Regenerates `resources/pec/tsl-it-ca.pem` from a downloaded TSL-IT:
    /// `TSL_IT_XML=/path/to/TSL-IT.xml cargo test write_bundled_snapshot -- --ignored`
    #[test]
    #[ignore]
    fn write_bundled_snapshot() {
        let xml = std::fs::read(std::env::var("TSL_IT_XML").unwrap()).unwrap();
        let certs = parse_tsl(&xml).unwrap();
        let out = concat!(env!("CARGO_MANIFEST_DIR"), "/resources/pec/tsl-it-ca.pem");
        std::fs::write(out, to_pem(&certs)).unwrap();
        println!("{} certificates written to {out}", certs.len());
    }

    /// The real TSL-IT is reachable over the webpki-roots-only client:
    /// `cargo test fetch_tsl_with_webpki_roots_only -- --ignored` (network).
    #[test]
    #[ignore]
    fn fetch_tsl_with_webpki_roots_only() {
        let xml = block_on(fetch_tsl()).unwrap();
        assert!(!parse_tsl(&xml).unwrap().is_empty());
    }
}
