//! `pec_verify_message`: fetch the raw message, cut the signed parts, check the
//! signature and the signer certificate, and report one [`PecVerdict`].

use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use der::Decode;
use tauri::Manager;
use x509_cert::Certificate;

use super::chain::{self, ChainOutcome};
use super::cms_verify::{self, CmsOutcome, SignerInfoOk};
use super::trust_list::{self, TrustAnchors};
use super::{mime_raw, PecVerdict};
use crate::imap::client::raw_fetch_message_base64;
use crate::imap::types::ImapConfig;

/// Messages above this size are not verified.
const MAX_MESSAGE_BYTES: usize = 100 * 1024 * 1024;

/// The verdict on a raw RFC 822 message. `anchors`: `None` when no trust list
/// could be loaded. `now` is used only when neither the signature nor the
/// envelope says when it was signed.
///
/// The CMS check comes first, so a tampered message is reported as such
/// whatever the `From` header and the trust list.
pub fn verdict_for(raw: &[u8], anchors: Option<&TrustAnchors>, now: i64) -> PecVerdict {
    let parts = match mime_raw::cut_signed(raw) {
        Ok(parts) => parts,
        Err(reason) => return unverifiable(reason),
    };
    let outcome = if parts.opaque {
        cms_verify::verify_attached(&parts.cms_der).0
    } else {
        cms_verify::verify_detached(&parts.cms_der, &parts.content)
    };
    let signer = match outcome {
        CmsOutcome::Ok(signer) => signer,
        CmsOutcome::Mismatch { what } => {
            return PecVerdict::InvalidSignature {
                what: what.to_string(),
            }
        }
        CmsOutcome::Unverifiable { reason } => return unverifiable(reason),
    };
    let headers = mime_raw::envelope_headers(raw);
    let Some(from) = headers.from else {
        return unverifiable("no_from");
    };
    let Some(anchors) = anchors else {
        return unverifiable("no_trust_list");
    };
    let outcome = chain::check_chain(
        &signer.signer_cert_der,
        &signer.carried_certs_der,
        &anchors.certs_der,
        // Without signingTime the date falls back to the envelope's Date:
        // header, which is NOT signed (attacker-controllable: it can move the
        // check into an expired certificate's validity). Real providers always
        // send signingTime, so this only matters for crafted envelopes.
        signer.signing_time.or(headers.date).unwrap_or(now),
        &from,
    );
    chain_verdict(outcome, signer, from, parts.canonicalized, anchors.source)
}

/// The verdict for a signature that verified, given the provider check.
fn chain_verdict(
    outcome: ChainOutcome,
    signer: SignerInfoOk,
    from: String,
    canonicalized: bool,
    trust_source: &str,
) -> PecVerdict {
    match outcome {
        ChainOutcome::Trusted { provider } => PecVerdict::Valid {
            provider,
            signer_email: from,
            signed_at: signer.signing_time,
            digest: signer.digest.to_string(),
            canonicalized,
            trust_source: trust_source.to_string(),
        },
        ChainOutcome::Untrusted { problems } => {
            let cert = Certificate::from_der(&signer.signer_cert_der).ok();
            PecVerdict::UntrustedCertificate {
                problems: problems.into_iter().map(str::to_string).collect(),
                signer_emails: cert
                    .as_ref()
                    .map(chain::listed_addresses)
                    .unwrap_or_default(),
                issuer: cert
                    .map(|cert| cert.tbs_certificate.issuer.to_string())
                    .unwrap_or_default(),
            }
        }
        ChainOutcome::Unverifiable { reason } => unverifiable(reason),
    }
}

fn unverifiable(reason: &str) -> PecVerdict {
    PecVerdict::Unverifiable {
        reason: reason.to_string(),
    }
}

/// The bytes of a fetched message (URL-safe base64, unpadded), refused above
/// `max` bytes: "too_large" | "fetch_failed".
fn decode_raw(encoded: &str, max: usize) -> Result<Vec<u8>, &'static str> {
    // Refused on the length of the text first, so nothing huge is allocated.
    if encoded.len() > max.saturating_mul(4).div_ceil(3) + 16 {
        return Err("too_large");
    }
    let raw = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| "fetch_failed")?;
    if raw.len() > max {
        return Err("too_large");
    }
    Ok(raw)
}

/// Whether the fetched bytes are the message the caller asked about: UIDs get
/// reassigned, and the server may hold another envelope at this one. The
/// Message-ID decides when the caller has one, else the size.
fn same_message(
    fetched_id: Option<&str>,
    fetched_size: usize,
    expected_id: Option<&str>,
    expected_size: Option<u32>,
) -> bool {
    fn bare(id: &str) -> &str {
        let id = id.trim();
        id.strip_prefix('<')
            .and_then(|inner| inner.strip_suffix('>'))
            .unwrap_or(id)
    }
    match (expected_id, expected_size) {
        (Some(expected), _) => fetched_id.is_some_and(|id| bare(id) == bare(expected)),
        (None, Some(size)) => usize::try_from(size) == Ok(fetched_size),
        (None, None) => true,
    }
}

/// [`verdict_for`], refused when the bytes are another message.
fn check_fetched(
    raw: &[u8],
    expected_id: Option<&str>,
    expected_size: Option<u32>,
    anchors: Option<&TrustAnchors>,
    now: i64,
) -> PecVerdict {
    let fetched_id = mime_raw::envelope_headers(raw).message_id;
    if !same_message(fetched_id.as_deref(), raw.len(), expected_id, expected_size) {
        return unverifiable("message_changed");
    }
    verdict_for(raw, anchors, now)
}

/// Verifies the S/MIME signature of one message, on the bytes fetched from the
/// server. Never fails: every problem is a verdict.
#[tauri::command]
pub async fn pec_verify_message(
    app: tauri::AppHandle,
    config: ImapConfig,
    folder: String,
    uid: u32,
    expected_message_id: Option<String>,
    expected_size: Option<u32>,
) -> PecVerdict {
    let verdict = verify(
        &app,
        &config,
        &folder,
        uid,
        expected_message_id,
        expected_size,
    )
    .await;
    log::info!("[pec] verify uid={uid} → {}", summary(&verdict));
    verdict
}

async fn verify(
    app: &tauri::AppHandle,
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    expected_message_id: Option<String>,
    expected_size: Option<u32>,
) -> PecVerdict {
    let encoded = match raw_fetch_message_base64(config, folder, uid).await {
        Ok(encoded) => encoded,
        Err(e) => {
            // IMAP client errors carry protocol/status text (a server reply
            // line, a folder name), never message bodies; capped anyway.
            let e: String = e.chars().take(200).collect();
            log::warn!("[pec] fetch failed uid={uid}: {e}");
            return unverifiable("fetch_failed");
        }
    };
    let anchors = match app.path().app_data_dir() {
        Ok(dir) => trust_list::load_anchors(&dir).await,
        Err(_) => None,
    };
    // Decoding, RSA and the chain search are CPU work.
    let task = tokio::task::spawn_blocking(move || match decode_raw(&encoded, MAX_MESSAGE_BYTES) {
        Ok(raw) => check_fetched(
            &raw,
            expected_message_id.as_deref(),
            expected_size,
            anchors.as_deref(),
            unix_now(),
        ),
        Err(reason) => unverifiable(reason),
    });
    task.await.unwrap_or_else(|_| {
        log::error!("[pec] verification task failed (uid={uid})");
        unverifiable("malformed")
    })
}

/// `status` or `status(reason)`: no message content, no addresses.
fn summary(verdict: &PecVerdict) -> String {
    match verdict {
        PecVerdict::Valid { .. } => "valid".to_string(),
        PecVerdict::InvalidSignature { what } => format!("invalid_signature({what})"),
        PecVerdict::UntrustedCertificate { problems, .. } => {
            format!("untrusted_certificate({})", problems.join(","))
        }
        PecVerdict::Unverifiable { reason } => format!("unverifiable({reason})"),
    }
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_secs()).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pec::trust_list::parse_pem;
    use base64::engine::general_purpose::STANDARD;

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pec/");
    const ENVELOPE: &[u8] = include_bytes!("../../tests/fixtures/pec/envelope.eml");
    const PART: &[u8] = include_bytes!("../../tests/fixtures/pec/envelope-signed-part.eml");
    const STREAM_SIGNED: &[u8] = include_bytes!("../../tests/fixtures/pec/stream-signed.der");
    const FROM: &str = "posta-certificata@pec.example.it";
    /// 2060-01-01T00:00:00Z: every fixture certificate has expired by then.
    const NOW: i64 = 2_840_140_800;

    fn fixture(name: &str) -> Vec<u8> {
        std::fs::read(format!("{FIXTURES}{name}")).unwrap()
    }

    fn anchors(names: &[&str]) -> TrustAnchors {
        TrustAnchors {
            certs_der: names
                .iter()
                .flat_map(|name| parse_pem(&fixture(&format!("{name}.pem"))))
                .collect(),
            source: "cache",
        }
    }

    fn root() -> TrustAnchors {
        anchors(&["root-ca"])
    }

    /// The signed part with a detached signature, under the given `From` line.
    fn envelope_with(from: Option<&str>, cms: &[u8]) -> Vec<u8> {
        let from = from.map(|f| format!("From: {f}\r\n")).unwrap_or_default();
        let mut raw = format!(
            "{from}Content-Type: multipart/signed; protocol=\"application/pkcs7-signature\"; \
             boundary=\"b\"\r\n\r\n--b\r\n"
        )
        .into_bytes();
        raw.extend_from_slice(PART);
        raw.extend_from_slice(
            format!(
                "\r\n--b\r\nContent-Type: application/pkcs7-signature\r\n\r\n{}\r\n--b--\r\n",
                STANDARD.encode(cms)
            )
            .as_bytes(),
        );
        raw
    }

    fn opaque(cms: &[u8]) -> Vec<u8> {
        format!(
            "From: {FROM}\r\nContent-Type: application/pkcs7-mime; smime-type=signed-data\r\n\r\n{}\r\n",
            STANDARD.encode(cms)
        )
        .into_bytes()
    }

    fn replaced(raw: &[u8], needle: &str, with: &str) -> Vec<u8> {
        let text = String::from_utf8(raw.to_vec()).unwrap();
        assert!(text.contains(needle), "{needle}");
        text.replacen(needle, with, 1).into_bytes()
    }

    fn tampered(raw: &[u8]) -> Vec<u8> {
        replaced(raw, "Corpo del messaggio", "Corpo del messaggiO")
    }

    fn invalid(what: &str) -> PecVerdict {
        PecVerdict::InvalidSignature { what: what.into() }
    }

    fn untrusted_problems(verdict: &PecVerdict) -> Vec<String> {
        match verdict {
            PecVerdict::UntrustedCertificate { problems, .. } => problems.clone(),
            other => panic!("expected untrusted_certificate, got {other:?}"),
        }
    }

    #[test]
    fn valid_envelope_is_valid() {
        let verdict = verdict_for(ENVELOPE, Some(&root()), NOW);
        let PecVerdict::Valid {
            provider,
            signer_email,
            signed_at,
            digest,
            canonicalized,
            trust_source,
        } = verdict
        else {
            panic!("expected valid, got {verdict:?}");
        };
        assert_eq!(provider, "Test Provider S.p.A.");
        assert_eq!(signer_email, FROM);
        assert!(signed_at.is_some_and(|t| t < NOW));
        assert_eq!(digest, "sha256");
        assert!(!canonicalized);
        assert_eq!(trust_source, "cache");
    }

    #[test]
    fn opaque_envelope_is_valid() {
        let verdict = verdict_for(&opaque(STREAM_SIGNED), Some(&root()), NOW);
        assert!(matches!(verdict, PecVerdict::Valid { .. }), "{verdict:?}");
    }

    #[test]
    fn tampered_body_is_invalid_signature() {
        assert_eq!(
            verdict_for(&tampered(ENVELOPE), Some(&root()), NOW),
            invalid("digest")
        );
    }

    #[test]
    fn valid_signature_wrong_ca_is_untrusted_not_invalid() {
        let verdict = verdict_for(ENVELOPE, Some(&anchors(&["fake-root"])), NOW);
        let PecVerdict::UntrustedCertificate {
            problems,
            signer_emails,
            issuer,
        } = verdict
        else {
            panic!("expected untrusted_certificate, got {verdict:?}");
        };
        assert_eq!(problems, ["unknown_issuer"]);
        assert_eq!(signer_emails, [FROM]);
        assert!(issuer.contains("CN=AgID CA1 TEST"), "{issuer}");
    }

    #[test]
    fn missing_trust_list_is_unverifiable() {
        assert_eq!(
            verdict_for(ENVELOPE, None, NOW),
            unverifiable("no_trust_list")
        );
        assert_eq!(
            verdict_for(&tampered(ENVELOPE), None, NOW),
            invalid("digest")
        );
    }

    #[test]
    fn precedence_table() {
        let good = fixture("detached-rsa-sha256.der");
        let mut bad_signature = good.clone();
        *bad_signature.last_mut().unwrap() ^= 1;
        let p521 = fixture("detached-p521.der");
        let root = root();
        let wrong = anchors(&["fake-root"]);
        let empty = anchors(&[]);
        let from = Some(FROM);

        let cases: Vec<(&str, Vec<u8>, Option<&TrustAnchors>, PecVerdict)> = vec![
            ("plain text", b"Content-Type: text/plain\r\n\r\nhi".to_vec(), Some(&root), unverifiable("not_signed")),
            ("plain text, no list", b"hi".to_vec(), None, unverifiable("not_signed")),
            ("no parts", b"Content-Type: multipart/signed; protocol=\"application/pkcs7-signature\"; boundary=b\r\n\r\n".to_vec(), Some(&root), unverifiable("malformed")),
            ("garbage cms", envelope_with(from, b"junk"), Some(&root), unverifiable("malformed")),
            ("p521, no list", envelope_with(from, &p521), None, unverifiable("unsupported_algorithm")),
            ("p521, no from", envelope_with(None, &p521), Some(&root), unverifiable("unsupported_algorithm")),
            ("tampered, no list", tampered(&envelope_with(from, &good)), None, invalid("digest")),
            ("tampered, wrong ca", tampered(&envelope_with(from, &good)), Some(&wrong), invalid("digest")),
            ("tampered, no from", tampered(&envelope_with(None, &good)), Some(&root), invalid("digest")),
            ("bad signature, no list", envelope_with(None, &bad_signature), None, invalid("signature")),
            ("no from", envelope_with(None, &good), Some(&root), unverifiable("no_from")),
            ("no from, no list", envelope_with(None, &good), None, unverifiable("no_from")),
            ("no list", envelope_with(from, &good), None, unverifiable("no_trust_list")),
        ];
        for (name, raw, anchors, expected) in cases {
            assert_eq!(verdict_for(&raw, anchors, NOW), expected, "{name}");
        }

        for anchors in [&wrong, &empty] {
            let verdict = verdict_for(&envelope_with(from, &good), Some(anchors), NOW);
            assert_eq!(untrusted_problems(&verdict), ["unknown_issuer"]);
        }
        let other_from = envelope_with(Some("mario@example.it"), &good);
        let verdict = verdict_for(&other_from, Some(&root), NOW);
        assert_eq!(untrusted_problems(&verdict), ["other_address"]);
        let verdict = verdict_for(&envelope_with(from, &good), Some(&root), NOW);
        assert!(matches!(verdict, PecVerdict::Valid { .. }), "{verdict:?}");
    }

    #[test]
    fn complex_chain_is_unverifiable() {
        let signer = SignerInfoOk {
            signer_cert_der: Vec::new(),
            carried_certs_der: Vec::new(),
            signing_time: None,
            digest: "sha256",
        };
        let outcome = ChainOutcome::Unverifiable {
            reason: "chain_too_complex",
        };
        assert_eq!(
            chain_verdict(outcome, signer, FROM.into(), false, "cache"),
            unverifiable("chain_too_complex")
        );
    }

    /// xorshift64*: deterministic, so a failure reproduces.
    struct Prng(u64);

    impl Prng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
        }

        fn bytes(&mut self, max: u64) -> Vec<u8> {
            let len = self.next() % max;
            (0..len).map(|_| (self.next() >> 24) as u8).collect()
        }
    }

    #[test]
    fn garbage_is_unverifiable_never_invalid() {
        let root = root();
        let check = |raw: &[u8], what: &str| {
            let verdict = verdict_for(raw, Some(&root), NOW);
            assert!(
                !matches!(verdict, PecVerdict::InvalidSignature { .. }),
                "{what}: {verdict:?}"
            );
        };

        let mut prng = Prng(0x5eed_1234_abcd_0001);
        for i in 0..1000 {
            let noise = prng.bytes(600);
            // Pure noise, noise as a signature, and noise as an opaque message.
            let raw = match i % 3 {
                0 => noise,
                1 => envelope_with(Some(FROM), &noise),
                _ => opaque(&noise),
            };
            check(&raw, &format!("random input {i}"));
        }

        let mut inputs: Vec<(String, Vec<u8>)> = std::fs::read_dir(FIXTURES)
            .unwrap()
            .map(|entry| {
                let name = entry.unwrap().file_name().into_string().unwrap();
                let bytes = fixture(&name);
                (name, bytes)
            })
            .collect();
        inputs.push(("opaque".into(), opaque(STREAM_SIGNED)));
        inputs.push((
            "bare-lf envelope".into(),
            String::from_utf8(ENVELOPE.to_vec())
                .unwrap()
                .replace("\r\n", "\n")
                .into_bytes(),
        ));
        for (name, bytes) in inputs {
            for i in 0..50 {
                let end = bytes.len() * i / 50;
                check(&bytes[..end], &format!("{name} cut at {end}"));
            }
        }
        assert!(mime_raw::cut_signed(ENVELOPE).is_ok());
    }

    #[test]
    fn same_message_compares_the_message_id() {
        let same = |fetched, expected| same_message(fetched, 10, Some(expected), Some(99));
        assert!(same(Some("<a@b.it>"), "a@b.it"));
        assert!(same(Some("  <a@b.it> "), " <a@b.it>"));
        assert!(same(Some("a@b.it"), "<a@b.it>"));
        assert!(!same(Some("<c@b.it>"), "a@b.it"));
        assert!(!same(Some("<A@b.it>"), "a@b.it"));
        // Only one pair of brackets is stripped.
        assert!(!same(Some("<<a@b.it>>"), "a@b.it"));
        assert!(!same(None, "a@b.it"));
    }

    #[test]
    fn same_message_falls_back_to_the_size() {
        assert!(same_message(Some("<a@b.it>"), 10, None, Some(10)));
        assert!(!same_message(Some("<a@b.it>"), 11, None, Some(10)));
        assert!(same_message(None, 11, None, None));
    }

    #[test]
    fn another_message_is_message_changed() {
        let id = mime_raw::envelope_headers(ENVELOPE).message_id;
        assert!(id.is_some());
        let check = |id: Option<&str>| check_fetched(ENVELOPE, id, None, Some(&root()), NOW);
        assert!(matches!(check(id.as_deref()), PecVerdict::Valid { .. }));
        assert_eq!(check(Some("other@b.it")), unverifiable("message_changed"));
    }

    #[test]
    fn decode_raw_limits_the_size() {
        let encode = |len: usize| URL_SAFE_NO_PAD.encode(vec![0xfbu8; len]);
        assert_eq!(decode_raw(&encode(300), 300).map(|v| v.len()), Ok(300));
        assert_eq!(decode_raw(&encode(301), 300), Err("too_large"));
        assert_eq!(decode_raw(&"A".repeat(10_000), 300), Err("too_large"));
        // Refused on its length, before any decoding.
        assert_eq!(decode_raw(&"!".repeat(10_000), 300), Err("too_large"));
        assert_eq!(decode_raw("!!!!", 300), Err("fetch_failed"));
        assert_eq!(MAX_MESSAGE_BYTES, 104_857_600);
    }

    #[test]
    fn verdict_json_shape() {
        let valid = PecVerdict::Valid {
            provider: "P".into(),
            signer_email: FROM.into(),
            signed_at: Some(5),
            digest: "sha256".into(),
            canonicalized: false,
            trust_source: "bundled".into(),
        };
        assert_eq!(
            serde_json::to_string(&valid).unwrap(),
            r#"{"status":"valid","provider":"P","signer_email":"posta-certificata@pec.example.it","signed_at":5,"digest":"sha256","canonicalized":false,"trust_source":"bundled"}"#
        );
        assert_eq!(
            serde_json::to_string(&unverifiable("no_from")).unwrap(),
            r#"{"status":"unverifiable","reason":"no_from"}"#
        );
        assert_eq!(
            serde_json::to_string(&invalid("digest")).unwrap(),
            r#"{"status":"invalid_signature","what":"digest"}"#
        );
        let untrusted = PecVerdict::UntrustedCertificate {
            problems: vec!["other_address".into()],
            signer_emails: vec![],
            issuer: "CN=X".into(),
        };
        assert_eq!(
            serde_json::to_string(&untrusted).unwrap(),
            r#"{"status":"untrusted_certificate","problems":["other_address"],"signer_emails":[],"issuer":"CN=X"}"#
        );
    }

    /// Manual check on real mail, which never enters the repository:
    /// `PEC_REAL_MAIL_DIR=/path/to/dir cargo test real_mail_verdicts -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_mail_verdicts() {
        let Ok(dir) = std::env::var("PEC_REAL_MAIL_DIR") else {
            println!("PEC_REAL_MAIL_DIR not set, skipping");
            return;
        };
        let anchors = TrustAnchors {
            certs_der: parse_pem(include_bytes!("../../resources/pec/tsl-it-ca.pem")),
            source: "bundled",
        };
        let now = unix_now();
        let mut files: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "eml"))
            .collect();
        files.sort();
        for path in files {
            let verdict = verdict_for(&std::fs::read(&path).unwrap(), Some(&anchors), now);
            println!(
                "{}: {}",
                path.file_name().unwrap_or_default().to_string_lossy(),
                serde_json::to_string(&verdict).unwrap()
            );
        }
    }
}
