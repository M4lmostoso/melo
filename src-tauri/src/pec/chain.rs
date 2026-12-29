//! Provider check for a PEC signer certificate: path to a TSL-IT anchor,
//! validity at signing time, envelope address, AgID issuer.
//!
//! Each link is signature-checked over the issued certificate's
//! `tbsCertificate` exactly as received; names only pick the candidates.

use std::collections::HashMap;

use const_oid::ObjectIdentifier;
use der::{Any, Decode, Tag, Tagged};
use x509_cert::ext::pkix::name::GeneralName;
use x509_cert::ext::pkix::{BasicConstraints, SubjectAltName};
use x509_cert::name::Name;
use x509_cert::Certificate;

use super::cms_verify;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChainOutcome {
    /// `provider`: the signer's subject `O`, else its `CN`.
    Trusted { provider: String },
    /// "unknown_issuer" | "not_pec_provider_ca" | "expired_at_signing" |
    /// "not_yet_valid_at_signing" | "other_address"
    Untrusted { problems: Vec<&'static str> },
    /// "chain_too_complex": the carried certificates form a graph too large to
    /// search within [`MAX_EXPANSIONS`] / [`MAX_PATHS`] and no path found was
    /// clean; a partial search is never read as an untrusted certificate.
    Unverifiable { reason: &'static str },
}

/// Issuer certificates between the signer and an anchor, anchor included.
const MAX_LINKS: usize = 6;
/// Carried certificates beyond this many are ignored (a signature carries 2-3).
const MAX_CARRIED: usize = 32;
/// Candidate paths evaluated; real chains have one or two.
const MAX_PATHS: usize = 32;
/// Search steps (issuer lookups from one certificate) per check. A real chain
/// takes 2-3; a crafted set of same-name, same-key CAs could otherwise make
/// the search try every ordering of the carried certificates.
const MAX_EXPANSIONS: usize = 10_000;
/// Search caps, injectable so tests can force an incomplete search.
#[derive(Clone, Copy)]
struct Limits {
    max_paths: usize,
    max_expansions: usize,
}

const LIMITS: Limits = Limits {
    max_paths: MAX_PATHS,
    max_expansions: MAX_EXPANSIONS,
};

/// Subject `O` of the CA that issues the PEC providers' certificates (AgID CA1).
const PEC_PROVIDER_CA_ORG: &str = "Agenzia per l'Italia Digitale";

const TAG_SEQUENCE: u8 = 0x30;

mod oid {
    use const_oid::ObjectIdentifier as Oid;

    pub const ORGANIZATION: Oid = Oid::new_unwrap("2.5.4.10");
    pub const COMMON_NAME: Oid = Oid::new_unwrap("2.5.4.3");
    pub const EMAIL_ADDRESS: Oid = Oid::new_unwrap("1.2.840.113549.1.9.1");
    pub const SUBJECT_ALT_NAME: Oid = Oid::new_unwrap("2.5.29.17");
    pub const BASIC_CONSTRAINTS: Oid = Oid::new_unwrap("2.5.29.19");
}

struct Node<'a> {
    cert: Certificate,
    /// Subject and issuer, case- and whitespace-folded once (see [`fold`]).
    subject_folded: String,
    issuer_folded: String,
    /// Index of the first node with the same public key: signature results
    /// are memoised per (certificate, key), not per (certificate, candidate).
    key_id: usize,
    /// `tbsCertificate`, sliced from the certificate as received.
    tbs: &'a [u8],
    der: &'a [u8],
    anchor: bool,
}

impl<'a> Node<'a> {
    fn parse(der: &'a [u8], anchor: bool) -> Option<Self> {
        let cert = Certificate::from_der(der).ok()?;
        let tbs = cms_verify::children(der, TAG_SEQUENCE)
            .ok()?
            .first()
            .copied()?;
        let subject_folded = fold(&cert.tbs_certificate.subject);
        let issuer_folded = fold(&cert.tbs_certificate.issuer);
        Some(Self {
            cert,
            subject_folded,
            issuer_folded,
            key_id: 0,
            tbs,
            der,
            anchor,
        })
    }
}

/// Checks the signer certificate of a PEC envelope against the trust anchors,
/// the envelope's `From` address and the PEC providers' CA, at `at` (unix
/// seconds, the signing time).
///
/// Every certificate (carried or anchor) whose subject names the current
/// issuer and whose key verifies the current certificate's signature over its
/// original `tbsCertificate` is tried, so two CA certificates with the same
/// name (AgID CA1 was re-issued) never hide each other.
pub fn check_chain(
    signer: &[u8],
    carried: &[Vec<u8>],
    anchors: &[Vec<u8>],
    at: i64,
    from: &str,
) -> ChainOutcome {
    check_chain_with(signer, carried, anchors, at, from, LIMITS)
}

fn check_chain_with(
    signer: &[u8],
    carried: &[Vec<u8>],
    anchors: &[Vec<u8>],
    at: i64,
    from: &str,
    limits: Limits,
) -> ChainOutcome {
    let Some(leaf) = Node::parse(signer, false) else {
        return ChainOutcome::Untrusted {
            problems: vec!["unknown_issuer"],
        };
    };

    // nodes[0] is the signer; the others are the candidate issuers.
    let mut nodes = vec![leaf];
    let candidates = carried
        .iter()
        .take(MAX_CARRIED)
        .map(|der| (der, false))
        .chain(anchors.iter().map(|der| (der, true)));
    for (der, from_anchors) in candidates {
        if nodes.iter().any(|node| node.der == der.as_slice()) {
            continue;
        }
        let anchor = from_anchors || anchors.iter().any(|a| a == der);
        if let Some(node) = Node::parse(der, anchor) {
            nodes.push(node);
        }
    }
    for index in 0..nodes.len() {
        let key_id = nodes.get(index).and_then(|node| {
            let spki = &node.cert.tbs_certificate.subject_public_key_info;
            nodes
                .iter()
                .position(|other| other.cert.tbs_certificate.subject_public_key_info == *spki)
        });
        if let (Some(key_id), Some(node)) = (key_id, nodes.get_mut(index)) {
            node.key_id = key_id;
        }
    }

    let mut search = Search {
        nodes: &nodes,
        paths: Vec::new(),
        verified: HashMap::new(),
        dead: HashMap::new(),
        expansions: 0,
        limits,
        truncated: false,
    };
    let finished = search.walk(0, &mut Vec::new()).is_some();
    // Budget exhausted or path cap reached with candidates left: a path not
    // yet tried might have been clean, so only a clean path found is a verdict
    // (Ruling 11). The address check below does not depend on the search.
    let complete = finished && !search.truncated;
    let paths = search.paths;

    let mut problems = match paths
        .iter()
        .map(|path| path_problems(&nodes, path, at))
        .min_by_key(Vec::len)
    {
        Some(best) if best.is_empty() || complete => best,
        Some(_) => {
            return ChainOutcome::Unverifiable {
                reason: "chain_too_complex",
            }
        }
        None if !complete => {
            return ChainOutcome::Unverifiable {
                reason: "chain_too_complex",
            }
        }
        None => {
            let mut problems = vec!["unknown_issuer"];
            if let Some(leaf) = nodes.first() {
                date_problems(&leaf.cert, at, &mut problems);
            }
            problems
        }
    };
    let leaf = nodes.first().map(|node| &node.cert);
    if !leaf.is_some_and(|cert| lists_address(cert, from)) {
        problems.push("other_address");
    }

    if problems.is_empty() {
        let subject = leaf.map(|cert| &cert.tbs_certificate.subject);
        let provider = subject
            .and_then(|name| name_attr(name, &oid::ORGANIZATION))
            .or_else(|| subject.and_then(|name| name_attr(name, &oid::COMMON_NAME)))
            .unwrap_or_default();
        ChainOutcome::Trusted { provider }
    } else {
        ChainOutcome::Untrusted { problems }
    }
}

struct Search<'n, 'a> {
    nodes: &'n [Node<'a>],
    /// Paths found, each listing node indexes, direct issuer first.
    paths: Vec<Vec<usize>>,
    /// (certificate, key id) -> the key verifies the certificate's signature.
    verified: HashMap<(usize, usize), bool>,
    /// Node -> largest number of remaining links with which it was proven
    /// unable to reach an anchor (whatever the path that led to it).
    dead: HashMap<usize, usize>,
    expansions: usize,
    limits: Limits,
    /// The path cap stopped the search with candidates still to try.
    truncated: bool,
}

/// What one [`Search::walk`] call learned.
struct Walked {
    found: bool,
    /// A candidate was skipped because it was already on the path: a failure
    /// depends on that path and must not be memoised.
    path_dependent: bool,
}

impl Search<'_, '_> {
    /// Depth-first search for paths from `nodes[current]` to an anchor.
    /// `None` when the expansion budget ran out.
    fn walk(&mut self, current: usize, path: &mut Vec<usize>) -> Option<Walked> {
        self.expansions += 1;
        if self.expansions > self.limits.max_expansions {
            return None;
        }
        let nodes = self.nodes;
        let mut walked = Walked {
            found: false,
            path_dependent: false,
        };
        let Some(child) = nodes.get(current) else {
            return Some(walked);
        };
        for (index, candidate) in nodes.iter().enumerate().skip(1) {
            if self.paths.len() >= self.limits.max_paths {
                self.truncated = true;
                return Some(walked);
            }
            if index == current
                || !(candidate.cert.tbs_certificate.subject == child.cert.tbs_certificate.issuer
                    || candidate.subject_folded == child.issuer_folded)
            {
                continue;
            }
            if path.contains(&index) {
                walked.path_dependent = true;
                continue;
            }
            let signs = *self
                .verified
                .entry((current, candidate.key_id))
                .or_insert_with(|| {
                    child.cert.signature.as_bytes().is_some_and(|signature| {
                        cms_verify::verifies(
                            &candidate.cert,
                            &child.cert.signature_algorithm,
                            child.tbs,
                            signature,
                        )
                    })
                });
            if !signs {
                continue;
            }
            path.push(index);
            if candidate.anchor {
                self.paths.push(path.clone());
                walked.found = true;
            } else if path.len() < MAX_LINKS && is_ca(&candidate.cert) {
                let remaining = MAX_LINKS - path.len();
                if self.dead.get(&index).is_some_and(|&dead| dead >= remaining) {
                    path.pop();
                    continue;
                }
                let Some(sub) = self.walk(index, path) else {
                    path.pop();
                    return None;
                };
                if sub.found {
                    walked.found = true;
                } else if sub.path_dependent {
                    walked.path_dependent = true;
                } else {
                    let dead = self.dead.entry(index).or_insert(0);
                    *dead = (*dead).max(remaining);
                }
            }
            path.pop();
        }
        Some(walked)
    }
}

/// Problems of one signature-checked path: dates of every certificate at
/// `at`, and the AgID rule on the signer's direct issuer.
fn path_problems(nodes: &[Node<'_>], path: &[usize], at: i64) -> Vec<&'static str> {
    let mut problems = Vec::new();
    let direct_issuer = path.first().and_then(|&index| nodes.get(index));
    let issued_by_agid = direct_issuer.is_some_and(|issuer| {
        name_attrs(&issuer.cert.tbs_certificate.subject, &oid::ORGANIZATION)
            .any(|org| org == PEC_PROVIDER_CA_ORG)
    });
    if !issued_by_agid {
        problems.push("not_pec_provider_ca");
    }
    for node in std::iter::once(0)
        .chain(path.iter().copied())
        .filter_map(|index| nodes.get(index))
    {
        date_problems(&node.cert, at, &mut problems);
    }
    problems
}

fn date_problems(cert: &Certificate, at: i64, problems: &mut Vec<&'static str>) {
    let validity = &cert.tbs_certificate.validity;
    let secs = |time: x509_cert::time::Time| {
        i64::try_from(time.to_unix_duration().as_secs()).unwrap_or(i64::MAX)
    };
    let mut push = |problem| {
        if !problems.contains(&problem) {
            problems.push(problem);
        }
    };
    if at > secs(validity.not_after) {
        push("expired_at_signing");
    }
    if at < secs(validity.not_before) {
        push("not_yet_valid_at_signing");
    }
}

fn is_ca(cert: &Certificate) -> bool {
    extension(cert, &oid::BASIC_CONSTRAINTS)
        .and_then(|value| BasicConstraints::from_der(value).ok())
        .is_some_and(|constraints| constraints.ca)
}

fn extension<'a>(cert: &'a Certificate, extn_id: &ObjectIdentifier) -> Option<&'a [u8]> {
    cert.tbs_certificate
        .extensions
        .iter()
        .flatten()
        .find(|ext| ext.extn_id == *extn_id)
        .map(|ext| ext.extn_value.as_bytes())
}

/// The addresses the certificate lists (SAN `rfc822Name` and subject
/// `emailAddress`), trimmed, lowercased and without repeats.
pub(crate) fn listed_addresses(cert: &Certificate) -> Vec<String> {
    let in_san: Vec<String> = extension(cert, &oid::SUBJECT_ALT_NAME)
        .and_then(|value| SubjectAltName::from_der(value).ok())
        .map(|san| {
            san.0
                .iter()
                .filter_map(|name| match name {
                    GeneralName::Rfc822Name(address) => Some(address.as_str().to_string()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    let mut addresses: Vec<String> = Vec::new();
    for address in in_san.into_iter().chain(name_attrs(
        &cert.tbs_certificate.subject,
        &oid::EMAIL_ADDRESS,
    )) {
        let address = address.trim().to_lowercase();
        if !address.is_empty() && !addresses.contains(&address) {
            addresses.push(address);
        }
    }
    addresses
}

/// The certificate lists `from` (case-insensitive).
fn lists_address(cert: &Certificate, from: &str) -> bool {
    listed_addresses(cert).contains(&from.trim().to_lowercase())
}

/// A name's text with case and spacing folded: issuer and subject match when
/// they are equal as decoded, or equal once folded (a CA may re-encode a
/// string type). Names only pick candidates; the signature decides.
fn fold(name: &Name) -> String {
    name.to_string()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn name_attr(name: &Name, attr_type: &ObjectIdentifier) -> Option<String> {
    name_attrs(name, attr_type).next()
}

fn name_attrs<'a>(
    name: &'a Name,
    attr_type: &'a ObjectIdentifier,
) -> impl Iterator<Item = String> + 'a {
    name.0
        .iter()
        .flat_map(|rdn| rdn.0.iter())
        .filter(move |attr| attr.oid == *attr_type)
        .filter_map(|attr| directory_string(&attr.value))
}

/// The text of a DirectoryString / IA5String attribute value.
fn directory_string(value: &Any) -> Option<String> {
    let bytes = value.value();
    match value.tag() {
        Tag::Utf8String | Tag::PrintableString | Tag::Ia5String | Tag::TeletexString => {
            std::str::from_utf8(bytes).ok().map(str::to_string)
        }
        Tag::BmpString => {
            let units: Option<Vec<u16>> = bytes
                .chunks(2)
                .map(|pair| pair.try_into().ok().map(u16::from_be_bytes))
                .collect();
            units.and_then(|units| String::from_utf16(&units).ok())
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pec/");
    const PROVIDER_FROM: &str = "posta-certificata@pec.example.it";

    /// 2026-06-01T00:00:00Z
    const AT: i64 = 1_780_272_000;
    /// 2023-06-01T00:00:00Z
    const AT_2023: i64 = 1_685_577_600;
    /// 2025-01-01T00:00:00Z
    const AT_2025: i64 = 1_735_689_600;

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

    fn trusted(provider: &str) -> ChainOutcome {
        ChainOutcome::Trusted {
            provider: provider.to_string(),
        }
    }

    fn untrusted(problems: &[&'static str]) -> ChainOutcome {
        ChainOutcome::Untrusted {
            problems: problems.to_vec(),
        }
    }

    #[test]
    fn provider_chain_is_trusted() {
        let leaf = der("provider");
        let carried = vec![leaf.clone(), der("intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
            trusted("Test Provider S.p.A.")
        );
    }

    #[test]
    fn ecdsa_provider_chain_is_trusted() {
        for name in ["provider-p256", "provider-p384"] {
            let leaf = der(name);
            let carried = vec![der("intermediate-ca")];
            assert_eq!(
                check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
                trusted("Test Provider S.p.A."),
                "{name}"
            );
        }
    }

    #[test]
    fn intermediate_as_anchor_is_trusted() {
        let leaf = der("provider");
        assert_eq!(
            check_chain(&leaf, &[], &[der("intermediate-ca")], AT, PROVIDER_FROM),
            trusted("Test Provider S.p.A.")
        );
    }

    #[test]
    fn from_matching_is_case_insensitive() {
        let leaf = der("provider");
        let carried = vec![der("intermediate-ca")];
        assert_eq!(
            check_chain(
                &leaf,
                &carried,
                &[der("root-ca")],
                AT,
                " Posta-Certificata@PEC.Example.IT "
            ),
            trusted("Test Provider S.p.A.")
        );
    }

    #[test]
    fn other_address_is_untrusted() {
        let leaf = der("other-agid");
        let carried = vec![der("intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
            untrusted(&["other_address"])
        );
    }

    #[test]
    fn leaf_not_issued_by_agid_is_not_pec_provider_ca() {
        let leaf = der("provider-testca");
        let carried = vec![der("test-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
            untrusted(&["not_pec_provider_ca"])
        );
    }

    #[test]
    fn unknown_root_is_untrusted() {
        let leaf = der("provider");
        let carried = vec![der("intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[], AT, PROVIDER_FROM),
            untrusted(&["unknown_issuer"])
        );
    }

    #[test]
    fn missing_intermediate_is_unknown_issuer() {
        let leaf = der("provider");
        assert_eq!(
            check_chain(&leaf, &[], &[der("root-ca")], AT, PROVIDER_FROM),
            untrusted(&["unknown_issuer"])
        );
    }

    #[test]
    fn forged_issuer_name_is_untrusted() {
        // The forged intermediate has the real intermediate's subject and
        // claims the real root as issuer, but the fake root signed it.
        let leaf = der("forged-provider");
        let carried = vec![der("forged-intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
            untrusted(&["unknown_issuer"])
        );
        // A same-name CA whose key did not sign the real leaf is no issuer.
        let leaf = der("provider");
        let carried = vec![der("forged-intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
            untrusted(&["unknown_issuer"])
        );
    }

    #[test]
    fn every_same_name_candidate_is_tried() {
        // Two CAs with the intermediate's name: the first one carried does
        // not verify the leaf, the second does.
        let leaf = der("provider");
        let carried = vec![der("forged-intermediate-ca"), der("intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
            trusted("Test Provider S.p.A.")
        );
    }

    #[test]
    fn only_ca_certificates_can_be_intermediates() {
        let ca = Certificate::from_der(&der("intermediate-ca")).unwrap();
        let leaf = Certificate::from_der(&der("provider")).unwrap();
        assert!(is_ca(&ca));
        assert!(!is_ca(&leaf));
    }

    #[test]
    fn tampered_leaf_is_unknown_issuer() {
        let mut leaf = der("provider");
        // The provider's subject O, inside tbsCertificate: the leaf still parses.
        let at = leaf
            .windows(b"Test Provider".len())
            .position(|window| window == b"Test Provider")
            .unwrap();
        leaf[at] = b'B';
        let carried = vec![der("intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT, PROVIDER_FROM),
            untrusted(&["unknown_issuer"])
        );
    }

    #[test]
    fn expired_today_but_valid_at_signing_time_is_valid() {
        let leaf = der("provider-expired");
        let carried = vec![der("intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT_2023, PROVIDER_FROM),
            trusted("Test Provider S.p.A.")
        );
    }

    #[test]
    fn expired_at_signing_time_is_untrusted() {
        let leaf = der("provider-expired");
        let carried = vec![der("intermediate-ca")];
        assert_eq!(
            check_chain(&leaf, &carried, &[der("root-ca")], AT_2025, PROVIDER_FROM),
            untrusted(&["expired_at_signing"])
        );
    }

    #[test]
    fn not_yet_valid_at_signing_time_is_untrusted() {
        let leaf = der("provider-expired");
        let carried = vec![der("intermediate-ca")];
        // 2022-06-01
        assert_eq!(
            check_chain(
                &leaf,
                &carried,
                &[der("root-ca")],
                1_654_041_600,
                PROVIDER_FROM
            ),
            untrusted(&["not_yet_valid_at_signing"])
        );
    }

    /// `count` copies of "Loop CA" (subject = issuer, one key, cA=true),
    /// each with its own serial and re-signed with the shared key: every
    /// copy verifies every other one, and none is an anchor.
    fn loop_cas(count: u8) -> Vec<Vec<u8>> {
        use rsa::pkcs1v15::Pkcs1v15Sign;
        use rsa::pkcs8::DecodePrivateKey;
        use sha2::{Digest, Sha256};

        let pem = std::fs::read_to_string(format!("{FIXTURES}loop-ca.key")).unwrap();
        let key = rsa::RsaPrivateKey::from_pkcs8_pem(&pem).unwrap();
        let base = der("loop-ca");
        let serial = Certificate::from_der(&base)
            .unwrap()
            .tbs_certificate
            .serial_number
            .as_bytes()
            .to_vec();
        let serial_at = base
            .windows(serial.len())
            .position(|window| window == serial.as_slice())
            .unwrap();
        (0..count)
            .map(|i| {
                let mut cert = base.clone();
                cert[serial_at + serial.len() - 1] = i;
                let tbs = cms_verify::children(&cert, TAG_SEQUENCE).unwrap()[0].to_vec();
                // sha256WithRSAEncryption: DigestInfo prefix for SHA-256.
                let padding = Pkcs1v15Sign {
                    hash_len: Some(32),
                    prefix: vec![
                        0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03,
                        0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
                    ]
                    .into(),
                };
                let signature = key.sign(padding, &Sha256::digest(&tbs)).unwrap();
                let len = cert.len();
                cert[len - signature.len()..].copy_from_slice(&signature);
                cert
            })
            .collect()
    }

    #[test]
    fn same_name_same_key_ca_loop_is_bounded() {
        let mut cas = loop_cas(33);
        let signer = cas.remove(0);
        // The copies really chain to each other.
        assert!(matches!(
            check_chain(&signer, &cas[..1], &[cas[0].clone()], AT, "x@example.it"),
            ChainOutcome::Untrusted { .. }
        ));
        let started = std::time::Instant::now();
        let outcome = check_chain(&signer, &cas, &[der("root-ca")], AT, PROVIDER_FROM);
        // Every failure in this graph depends on the path that reached it (the
        // other copies are on it), so the dead-end memo can prove nothing and
        // the expansion budget is what ends the search.
        assert_eq!(
            outcome,
            ChainOutcome::Unverifiable {
                reason: "chain_too_complex"
            }
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn copies_of_a_loop_ca_chain_to_an_anchor_copy() {
        // Sanity check of loop_cas: a copy as anchor is found as issuer.
        let cas = loop_cas(2);
        assert_eq!(
            check_chain(&cas[0], &[], &[cas[1].clone()], AT, "x@example.it"),
            untrusted(&["not_pec_provider_ca", "other_address"])
        );
    }

    #[test]
    fn path_cap_with_untrusted_paths_is_too_complex() {
        // 33 anchor copies of a self-issued non-AgID CA: every one is a path
        // with problems, and the 33rd is never tried (MAX_PATHS = 32).
        let mut cas = loop_cas(34);
        let signer = cas.remove(0);
        assert_eq!(
            check_chain(&signer, &[], &cas, AT, "x@example.it"),
            ChainOutcome::Unverifiable {
                reason: "chain_too_complex"
            }
        );
        // Within the cap the same graph is scored as usual.
        assert_eq!(
            check_chain(&signer, &[], &cas[..2], AT, "x@example.it"),
            untrusted(&["not_pec_provider_ca", "other_address"])
        );
    }

    #[test]
    fn incomplete_search_with_untrusted_best_path_is_too_complex() {
        // The only path found goes through a non-AgID CA; the cap stops the
        // search with candidates still untried.
        let carried = vec![der("test-ca"), der("intermediate-ca")];
        let one_path = Limits {
            max_paths: 1,
            max_expansions: MAX_EXPANSIONS,
        };
        let outcome = check_chain_with(
            &der("provider-testca"),
            &carried,
            &[der("root-ca")],
            AT,
            PROVIDER_FROM,
            one_path,
        );
        assert_eq!(
            outcome,
            ChainOutcome::Unverifiable {
                reason: "chain_too_complex"
            }
        );
        // Budget exhausted after an untrusted path was found: the anchor copy
        // is carried first and taken at once, the next copy starts a loop.
        let mut cas = loop_cas(10);
        let signer = cas.remove(0);
        let tiny_budget = Limits {
            max_paths: MAX_PATHS,
            max_expansions: 50,
        };
        assert_eq!(
            check_chain_with(
                &signer,
                &cas,
                &[cas[0].clone()],
                AT,
                "x@example.it",
                tiny_budget
            ),
            ChainOutcome::Unverifiable {
                reason: "chain_too_complex"
            }
        );
        // The same leaf with a complete search is scored.
        assert_eq!(
            check_chain(
                &der("provider-testca"),
                &carried,
                &[der("root-ca")],
                AT,
                PROVIDER_FROM
            ),
            untrusted(&["not_pec_provider_ca"])
        );
    }

    #[test]
    fn incomplete_search_with_trusted_path_is_trusted() {
        // The real intermediate is tried first and reaches the root; the cap
        // then stops the search before the forged same-name CA.
        let leaf = der("provider");
        let carried = vec![der("intermediate-ca"), der("forged-intermediate-ca")];
        let one_path = Limits {
            max_paths: 1,
            max_expansions: MAX_EXPANSIONS,
        };
        assert_eq!(
            check_chain_with(
                &leaf,
                &carried,
                &[der("root-ca")],
                AT,
                PROVIDER_FROM,
                one_path
            ),
            trusted("Test Provider S.p.A.")
        );
    }

    #[test]
    fn garbage_signer_is_unknown_issuer() {
        assert_eq!(
            check_chain(
                b"\x30\x03\x02\x01\x00",
                &[],
                &[der("root-ca")],
                AT,
                PROVIDER_FROM
            ),
            untrusted(&["unknown_issuer"])
        );
    }
}
