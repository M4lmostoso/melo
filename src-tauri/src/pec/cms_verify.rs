//! CMS (RFC 5652) `SignedData` check for PEC envelopes: content digest and
//! signature value, computed over slices of the bytes that were received.
//!
//! Nothing that is hashed is ever re-encoded. The input is first passed through
//! [`super::ber::to_der`], which is byte-identical wherever the input already had
//! definite lengths; `signedAttrs` and certificates are then cut out of that
//! buffer as raw TLVs. The decoded `cms`/`x509-cert` structures are only read
//! for their values (algorithms, identifiers, attributes), never re-encoded.
//!
//! Verdict rule: `Mismatch` only when the structure was fully parsed, every
//! algorithm is supported, and the digest or the signature value provably does
//! not match. Any other doubt is `Unverifiable`.

use std::borrow::Cow;

use cms::signed_data::{SignerIdentifier, SignerInfo};
use const_oid::ObjectIdentifier;
use der::asn1::{GeneralizedTime, OctetString, UtcTime};
use der::{Decode, Header, Reader, SliceReader};
use rsa::pkcs1v15::Pkcs1v15Sign;
use rsa::traits::PublicKeyParts;
use rsa::{BigUint, RsaPublicKey};
use sha2::Digest;
use signature::hazmat::PrehashVerifier;
use x509_cert::ext::pkix::SubjectKeyIdentifier;
use x509_cert::Certificate;

use super::ber;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignerInfoOk {
    /// The signer certificate, as carried in the signature.
    pub signer_cert_der: Vec<u8>,
    /// Every certificate carried in the signature, signer included.
    pub carried_certs_der: Vec<Vec<u8>>,
    /// The `signingTime` signed attribute, in unix seconds.
    pub signing_time: Option<i64>,
    /// "sha1" | "sha256" | "sha384" | "sha512"
    pub digest: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CmsOutcome {
    Ok(SignerInfoOk),
    /// "digest" | "signature"
    Mismatch {
        what: &'static str,
    },
    /// "malformed" | "unsupported_algorithm" | "no_signer_certificate" | "no_signed_attributes"
    Unverifiable {
        reason: &'static str,
    },
}

const MALFORMED: CmsOutcome = CmsOutcome::Unverifiable {
    reason: "malformed",
};
const UNSUPPORTED: CmsOutcome = CmsOutcome::Unverifiable {
    reason: "unsupported_algorithm",
};

/// RSA keys up to this size are accepted (the `rsa` crate default is 4096).
const MAX_RSA_BITS: usize = 8192;

mod oid {
    use const_oid::ObjectIdentifier as Oid;

    pub const SIGNED_DATA: Oid = Oid::new_unwrap("1.2.840.113549.1.7.2");
    pub const MESSAGE_DIGEST: Oid = Oid::new_unwrap("1.2.840.113549.1.9.4");
    pub const SIGNING_TIME: Oid = Oid::new_unwrap("1.2.840.113549.1.9.5");
    pub const SUBJECT_KEY_ID: Oid = Oid::new_unwrap("2.5.29.14");

    pub const SHA1: Oid = Oid::new_unwrap("1.3.14.3.2.26");
    pub const SHA256: Oid = Oid::new_unwrap("2.16.840.1.101.3.4.2.1");
    pub const SHA384: Oid = Oid::new_unwrap("2.16.840.1.101.3.4.2.2");
    pub const SHA512: Oid = Oid::new_unwrap("2.16.840.1.101.3.4.2.3");

    pub const RSA_ENCRYPTION: Oid = Oid::new_unwrap("1.2.840.113549.1.1.1");
    pub const RSASSA_PSS: Oid = Oid::new_unwrap("1.2.840.113549.1.1.10");
    pub const SHA1_WITH_RSA: Oid = Oid::new_unwrap("1.2.840.113549.1.1.5");
    pub const SHA256_WITH_RSA: Oid = Oid::new_unwrap("1.2.840.113549.1.1.11");
    pub const SHA384_WITH_RSA: Oid = Oid::new_unwrap("1.2.840.113549.1.1.12");
    pub const SHA512_WITH_RSA: Oid = Oid::new_unwrap("1.2.840.113549.1.1.13");
    pub const MGF1: Oid = Oid::new_unwrap("1.2.840.113549.1.1.8");

    pub const EC_PUBLIC_KEY: Oid = Oid::new_unwrap("1.2.840.10045.2.1");
    pub const P256: Oid = Oid::new_unwrap("1.2.840.10045.3.1.7");
    pub const P384: Oid = Oid::new_unwrap("1.3.132.0.34");
    pub const ECDSA_SHA1: Oid = Oid::new_unwrap("1.2.840.10045.4.1");
    pub const ECDSA_SHA256: Oid = Oid::new_unwrap("1.2.840.10045.4.3.2");
    pub const ECDSA_SHA384: Oid = Oid::new_unwrap("1.2.840.10045.4.3.3");
    pub const ECDSA_SHA512: Oid = Oid::new_unwrap("1.2.840.10045.4.3.4");
}

/// Verifies a detached signature (`multipart/signed`) over `content`, the
/// signed MIME part exactly as received.
pub fn verify_detached(cms_der: &[u8], content: &[u8]) -> CmsOutcome {
    let Ok(normalised) = ber::to_der(cms_der) else {
        return MALFORMED;
    };
    let Ok(parts) = split_signed_data(&normalised) else {
        return MALFORMED;
    };
    let rewrote = matches!(normalised, Cow::Owned(_));
    verify_parts(cms_der, rewrote, &parts, content)
}

/// Verifies an opaque signature (`application/pkcs7-mime; smime-type=signed-data`)
/// and returns the content it carries, when there is one.
pub fn verify_attached(cms_der: &[u8]) -> (CmsOutcome, Option<Vec<u8>>) {
    let Ok(normalised) = ber::to_der(cms_der) else {
        return (MALFORMED, None);
    };
    let Ok(parts) = split_signed_data(&normalised) else {
        return (MALFORMED, None);
    };
    let Some(content) = parts.econtent else {
        return (MALFORMED, None);
    };
    let rewrote = matches!(normalised, Cow::Owned(_));
    let outcome = verify_parts(cms_der, rewrote, &parts, content);
    (outcome, Some(content.to_vec()))
}

// ---------------------------------------------------------------------------
// Raw structure: TLV slices of the normalised buffer
// ---------------------------------------------------------------------------

const TAG_SEQUENCE: u8 = 0x30;
const TAG_SET: u8 = 0x31;
const TAG_OCTET_STRING: u8 = 0x04;
const TAG_CONTEXT_0: u8 = 0xA0;
const TAG_CONTEXT_1: u8 = 0xA1;

/// The parts of a `SignedData` the check needs, as raw TLVs of the buffer.
struct SignedDataParts<'a> {
    /// `certificates` entries that are plain X.509 certificates.
    certificates: Vec<&'a [u8]>,
    /// One TLV per `SignerInfo`.
    signer_infos: Vec<&'a [u8]>,
    /// The `eContent` OCTET STRING value, when the content is embedded.
    econtent: Option<&'a [u8]>,
}

/// The value bytes of a single TLV that must span all of `tlv`.
fn value_of(tlv: &[u8], tag: u8) -> der::Result<&[u8]> {
    if tlv.first() != Some(&tag) {
        return Err(der::ErrorKind::Failed.into());
    }
    let mut reader = SliceReader::new(tlv)?;
    let header = Header::decode(&mut reader)?;
    let value = reader.read_slice(header.length)?;
    reader.finish(value)
}

/// The TLVs directly inside a constructed TLV with the given tag.
pub(crate) fn children(tlv: &[u8], tag: u8) -> der::Result<Vec<&[u8]>> {
    let value = value_of(tlv, tag)?;
    let mut reader = SliceReader::new(value)?;
    let mut out = Vec::new();
    while !reader.is_finished() {
        out.push(reader.tlv_bytes()?);
    }
    Ok(out)
}

fn split_signed_data(buffer: &[u8]) -> der::Result<SignedDataParts<'_>> {
    // ContentInfo ::= SEQUENCE { contentType, [0] EXPLICIT content }
    let content_info = children(buffer, TAG_SEQUENCE)?;
    let [content_type, explicit] = content_info.as_slice() else {
        return Err(der::ErrorKind::Failed.into());
    };
    if ObjectIdentifier::from_der(content_type)? != oid::SIGNED_DATA {
        return Err(der::ErrorKind::Failed.into());
    }
    let inner = children(explicit, TAG_CONTEXT_0)?;
    let [signed_data] = inner.as_slice() else {
        return Err(der::ErrorKind::Failed.into());
    };

    // SignedData ::= SEQUENCE { version, digestAlgorithms SET, encapContentInfo,
    //   certificates [0] IMPLICIT OPTIONAL, crls [1] IMPLICIT OPTIONAL, signerInfos SET }
    let fields = children(signed_data, TAG_SEQUENCE)?;
    let mut fields = fields.into_iter().skip(2); // version, digestAlgorithms
    let encap = fields.next().ok_or(der::ErrorKind::Failed)?;
    let mut certificates = Vec::new();
    let mut signer_infos = None;
    for field in fields {
        match field.first() {
            Some(&TAG_CONTEXT_0) if signer_infos.is_none() => {
                // CertificateChoices: only the plain `Certificate` (a SEQUENCE)
                // can be a signer certificate; the tagged alternatives are skipped.
                certificates = children(field, TAG_CONTEXT_0)?
                    .into_iter()
                    .filter(|choice| choice.first() == Some(&TAG_SEQUENCE))
                    .collect();
            }
            Some(&TAG_CONTEXT_1) if signer_infos.is_none() => {}
            Some(&TAG_SET) if signer_infos.is_none() => {
                signer_infos = Some(children(field, TAG_SET)?);
            }
            _ => return Err(der::ErrorKind::Failed.into()),
        }
    }

    // EncapsulatedContentInfo ::= SEQUENCE { eContentType, eContent [0] EXPLICIT OCTET STRING OPTIONAL }
    let econtent = match children(encap, TAG_SEQUENCE)?.as_slice() {
        [_] => None,
        [_, explicit] => match children(explicit, TAG_CONTEXT_0)?.as_slice() {
            [octets] => Some(value_of(octets, TAG_OCTET_STRING)?),
            _ => return Err(der::ErrorKind::Failed.into()),
        },
        _ => return Err(der::ErrorKind::Failed.into()),
    };

    Ok(SignedDataParts {
        certificates,
        signer_infos: signer_infos.ok_or(der::ErrorKind::Failed)?,
        econtent,
    })
}

/// The `[0] IMPLICIT signedAttrs` TLV of a raw `SignerInfo`, when present.
fn signed_attrs_tlv(signer_info: &[u8]) -> der::Result<Option<&[u8]>> {
    // SignerInfo ::= SEQUENCE { version, sid, digestAlgorithm, signedAttrs [0] OPTIONAL, ... }
    let fields = children(signer_info, TAG_SEQUENCE)?;
    Ok(fields
        .get(3)
        .copied()
        .filter(|tlv| tlv.first() == Some(&TAG_CONTEXT_0)))
}

// ---------------------------------------------------------------------------
// Algorithms
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Hash {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

const ALL_HASHES: [Hash; 4] = [Hash::Sha1, Hash::Sha256, Hash::Sha384, Hash::Sha512];

impl Hash {
    fn from_oid(oid: &ObjectIdentifier) -> Option<Self> {
        match *oid {
            oid::SHA1 => Some(Self::Sha1),
            oid::SHA256 => Some(Self::Sha256),
            oid::SHA384 => Some(Self::Sha384),
            oid::SHA512 => Some(Self::Sha512),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Sha1 => "sha1",
            Self::Sha256 => "sha256",
            Self::Sha384 => "sha384",
            Self::Sha512 => "sha512",
        }
    }

    /// Hash of the concatenation of `parts`.
    fn digest(self, parts: &[&[u8]]) -> Vec<u8> {
        fn run<D: Digest>(parts: &[&[u8]]) -> Vec<u8> {
            let mut hasher = D::new();
            for part in parts {
                hasher.update(part);
            }
            hasher.finalize().to_vec()
        }
        match self {
            Self::Sha1 => run::<sha1::Sha1>(parts),
            Self::Sha256 => run::<sha2::Sha256>(parts),
            Self::Sha384 => run::<sha2::Sha384>(parts),
            Self::Sha512 => run::<sha2::Sha512>(parts),
        }
    }

    /// PKCS#1 v1.5 `DigestInfo` prefixes (RFC 8017 §9.2 note 1): with the
    /// NULL parameters, and without them (RFC 4055 §2.1 allows both).
    fn digest_info_prefixes(self) -> [&'static [u8]; 2] {
        match self {
            Self::Sha1 => [
                &[
                    0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00,
                    0x04, 0x14,
                ],
                &[
                    0x30, 0x1f, 0x30, 0x07, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x04, 0x14,
                ],
            ],
            Self::Sha256 => [
                &[
                    0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04,
                    0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
                ],
                &[
                    0x30, 0x2f, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04,
                    0x02, 0x01, 0x04, 0x20,
                ],
            ],
            Self::Sha384 => [
                &[
                    0x30, 0x41, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04,
                    0x02, 0x02, 0x05, 0x00, 0x04, 0x30,
                ],
                &[
                    0x30, 0x3f, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04,
                    0x02, 0x02, 0x04, 0x30,
                ],
            ],
            Self::Sha512 => [
                &[
                    0x30, 0x51, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04,
                    0x02, 0x03, 0x05, 0x00, 0x04, 0x40,
                ],
                &[
                    0x30, 0x4f, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04,
                    0x02, 0x03, 0x04, 0x40,
                ],
            ],
        }
    }

    fn output_len(self) -> usize {
        match self {
            Self::Sha1 => 20,
            Self::Sha256 => 32,
            Self::Sha384 => 48,
            Self::Sha512 => 64,
        }
    }
}

/// `SignerInfo.signatureAlgorithm`, resolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scheme {
    /// PKCS#1 v1.5; the hash named by the algorithm (`None` for plain `rsaEncryption`).
    Pkcs1(Option<Hash>),
    Pss {
        hash: Hash,
        salt_len: usize,
    },
    Ecdsa(Hash),
}

fn resolve_scheme(sig_alg: &spki::AlgorithmIdentifierOwned) -> Option<Scheme> {
    Some(match sig_alg.oid {
        oid::RSA_ENCRYPTION => Scheme::Pkcs1(None),
        oid::SHA1_WITH_RSA => Scheme::Pkcs1(Some(Hash::Sha1)),
        oid::SHA256_WITH_RSA => Scheme::Pkcs1(Some(Hash::Sha256)),
        oid::SHA384_WITH_RSA => Scheme::Pkcs1(Some(Hash::Sha384)),
        oid::SHA512_WITH_RSA => Scheme::Pkcs1(Some(Hash::Sha512)),
        oid::ECDSA_SHA1 => Scheme::Ecdsa(Hash::Sha1),
        oid::ECDSA_SHA256 => Scheme::Ecdsa(Hash::Sha256),
        oid::ECDSA_SHA384 => Scheme::Ecdsa(Hash::Sha384),
        oid::ECDSA_SHA512 => Scheme::Ecdsa(Hash::Sha512),
        oid::RSASSA_PSS => {
            // RSASSA-PSS-params must be present (the fields inside may take
            // their RFC 4055 defaults); MGF1 must use the signature's hash.
            let params = sig_alg.parameters.as_ref()?;
            let params = params.decode_as::<rsa::pkcs1::RsaPssParams<'_>>().ok()?;
            let hash = Hash::from_oid(&params.hash.oid)?;
            if params.mask_gen.oid != oid::MGF1 {
                return None;
            }
            let mgf_hash = params.mask_gen.parameters.as_ref()?;
            if Hash::from_oid(&mgf_hash.oid)? != hash
                || params.trailer_field != rsa::pkcs1::TrailerField::BC
            {
                return None;
            }
            Scheme::Pss {
                hash,
                salt_len: usize::from(params.salt_len),
            }
        }
        _ => return None,
    })
}

enum PublicKey {
    Rsa(RsaPublicKey),
    P256(p256::ecdsa::VerifyingKey),
    P384(p384::ecdsa::VerifyingKey),
}

/// The certificate's key, or the `Unverifiable` outcome explaining why not.
fn public_key(cert: &Certificate) -> Result<PublicKey, CmsOutcome> {
    let spki = &cert.tbs_certificate.subject_public_key_info;
    let key_bytes = spki.subject_public_key.as_bytes().ok_or(MALFORMED)?;
    match spki.algorithm.oid {
        oid::RSA_ENCRYPTION | oid::RSASSA_PSS => {
            let key = rsa::pkcs1::RsaPublicKey::from_der(key_bytes).map_err(|_| MALFORMED)?;
            let n = BigUint::from_bytes_be(key.modulus.as_bytes());
            let e = BigUint::from_bytes_be(key.public_exponent.as_bytes());
            RsaPublicKey::new_with_max_size(n, e, MAX_RSA_BITS)
                .map(PublicKey::Rsa)
                .map_err(|_| UNSUPPORTED)
        }
        oid::EC_PUBLIC_KEY => {
            let curve = spki
                .algorithm
                .parameters
                .as_ref()
                .and_then(|params| params.decode_as::<ObjectIdentifier>().ok())
                .ok_or(UNSUPPORTED)?;
            match curve {
                oid::P256 => p256::ecdsa::VerifyingKey::from_sec1_bytes(key_bytes)
                    .map(PublicKey::P256)
                    .map_err(|_| MALFORMED),
                oid::P384 => p384::ecdsa::VerifyingKey::from_sec1_bytes(key_bytes)
                    .map(PublicKey::P384)
                    .map_err(|_| MALFORMED),
                _ => Err(UNSUPPORTED),
            }
        }
        _ => Err(UNSUPPORTED),
    }
}

enum SignatureCheck {
    Valid,
    Invalid,
    /// The signature value is not even well-formed (a non-DER ECDSA value, an
    /// RSA value whose length is not the modulus length).
    Undecodable,
}

/// Checks `signature` over the signed attributes, hashed with each of `hashes`
/// in turn: valid as soon as one verifies.
fn check_signature(
    key: &PublicKey,
    scheme: Scheme,
    hashes: &[Hash],
    signed_attrs: &[&[u8]],
    signature: &[u8],
) -> SignatureCheck {
    // Tampering cannot change the length of an RSA signature value.
    if let PublicKey::Rsa(key) = key {
        if signature.len() != key.size() {
            return SignatureCheck::Undecodable;
        }
    }
    for &hash in hashes {
        let hashed = hash.digest(signed_attrs);
        let valid = match (key, scheme) {
            (PublicKey::Rsa(key), Scheme::Pkcs1(_)) => {
                hash.digest_info_prefixes().iter().any(|prefix| {
                    let padding = Pkcs1v15Sign {
                        hash_len: Some(hash.output_len()),
                        prefix: (*prefix).into(),
                    };
                    key.verify(padding, &hashed, signature).is_ok()
                })
            }
            (PublicKey::Rsa(key), Scheme::Pss { salt_len, .. }) => {
                let padding = match hash {
                    Hash::Sha1 => rsa::Pss::new_with_salt::<sha1::Sha1>(salt_len),
                    Hash::Sha256 => rsa::Pss::new_with_salt::<sha2::Sha256>(salt_len),
                    Hash::Sha384 => rsa::Pss::new_with_salt::<sha2::Sha384>(salt_len),
                    Hash::Sha512 => rsa::Pss::new_with_salt::<sha2::Sha512>(salt_len),
                };
                key.verify(padding, &hashed, signature).is_ok()
            }
            (PublicKey::P256(key), Scheme::Ecdsa(_)) => {
                let Ok(sig) = p256::ecdsa::Signature::from_der(signature) else {
                    return SignatureCheck::Undecodable;
                };
                key.verify_prehash(&ecdsa_prehash(&hashed, 32), &sig)
                    .is_ok()
            }
            (PublicKey::P384(key), Scheme::Ecdsa(_)) => {
                let Ok(sig) = p384::ecdsa::Signature::from_der(signature) else {
                    return SignatureCheck::Undecodable;
                };
                key.verify_prehash(&ecdsa_prehash(&hashed, 48), &sig)
                    .is_ok()
            }
            // Key/scheme pairs are filtered before this point.
            _ => false,
        };
        if valid {
            return SignatureCheck::Valid;
        }
    }
    SignatureCheck::Invalid
}

/// Whether `issuer`'s key verifies `signature` (algorithm `sig_alg`) over
/// `signed`: a certificate's `tbsCertificate`, sliced from the bytes that were
/// received. Unsupported algorithms or keys verify nothing.
pub(crate) fn verifies(
    issuer: &Certificate,
    sig_alg: &spki::AlgorithmIdentifierOwned,
    signed: &[u8],
    signature: &[u8],
) -> bool {
    let (Some(scheme), Ok(key)) = (resolve_scheme(sig_alg), public_key(issuer)) else {
        return false;
    };
    let named: [Hash; 1];
    let hashes: &[Hash] = match scheme {
        // Plain rsaEncryption names no hash; DigestInfo binds the real one.
        Scheme::Pkcs1(None) => &ALL_HASHES,
        Scheme::Pkcs1(Some(hash)) | Scheme::Ecdsa(hash) | Scheme::Pss { hash, .. } => {
            named = [hash];
            &named
        }
    };
    let key_fits_scheme = matches!(
        (&key, scheme),
        (PublicKey::Rsa(_), Scheme::Pkcs1(_) | Scheme::Pss { .. })
            | (PublicKey::P256(_) | PublicKey::P384(_), Scheme::Ecdsa(_))
    );
    key_fits_scheme
        && matches!(
            check_signature(&key, scheme, hashes, &[signed], signature),
            SignatureCheck::Valid
        )
}

/// The `ecdsa` crate refuses (with the same error as a bad signature) a
/// prehash shorter than half the field, e.g. SHA-1 on P-384. ECDSA reads the
/// hash as an integer (bits2int), so left-padding it with zeros to the field
/// size is exact, and the refusal can no longer pass for a mismatch.
fn ecdsa_prehash(hashed: &[u8], field_len: usize) -> Cow<'_, [u8]> {
    match field_len.checked_sub(hashed.len()) {
        Some(pad) if pad > 0 => {
            let mut padded = vec![0u8; pad];
            padded.extend_from_slice(hashed);
            Cow::Owned(padded)
        }
        _ => Cow::Borrowed(hashed),
    }
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/// `rewrote`: `to_der` changed the input, so slices of the parsed buffer may
/// not be bytes that were received.
fn verify_parts(
    original: &[u8],
    rewrote: bool,
    parts: &SignedDataParts<'_>,
    content: &[u8],
) -> CmsOutcome {
    let certificates: Vec<(&[u8], Certificate)> = parts
        .certificates
        .iter()
        .filter_map(|tlv| Certificate::from_der(tlv).ok().map(|cert| (*tlv, cert)))
        .collect();

    // The SignerInfos are not signed as a whole: anyone can append one. So
    // the verdict must not depend on their order. One that verifies wins; any
    // doubt on one that could not be evaluated outweighs a mismatch on
    // another; `Mismatch` only when every evaluable signer mismatched. A
    // signer whose certificate is not carried could not be evaluated at all.
    let mut unverifiable: Option<CmsOutcome> = None;
    let mut mismatch: Option<CmsOutcome> = None;
    let mut no_certificate: Option<CmsOutcome> = None;
    for raw in &parts.signer_infos {
        let outcome = verify_signer(original, rewrote, raw, &certificates, content);
        match outcome {
            CmsOutcome::Ok(mut ok) => {
                ok.carried_certs_der = parts.certificates.iter().map(|c| c.to_vec()).collect();
                return CmsOutcome::Ok(ok);
            }
            CmsOutcome::Unverifiable {
                reason: "no_signer_certificate",
            } => {
                no_certificate.get_or_insert(outcome);
            }
            CmsOutcome::Unverifiable { .. } => {
                unverifiable.get_or_insert(outcome);
            }
            CmsOutcome::Mismatch { .. } => {
                mismatch.get_or_insert(outcome);
            }
        }
    }
    unverifiable
        .or(mismatch)
        .or(no_certificate)
        .unwrap_or(MALFORMED)
}

/// Certificates matching one SignerIdentifier that are tried; more than this
/// (a real signature carries one) only costs time, and is never a verdict.
const MAX_SIGNER_CANDIDATES: usize = 16;

fn verify_signer(
    original: &[u8],
    rewrote: bool,
    raw: &[u8],
    certificates: &[(&[u8], Certificate)],
    content: &[u8],
) -> CmsOutcome {
    let Ok(info) = SignerInfo::from_der(raw) else {
        return MALFORMED;
    };
    let Some(digest_hash) = Hash::from_oid(&info.digest_alg.oid) else {
        return UNSUPPORTED;
    };
    let Some(scheme) = resolve_scheme(&info.signature_algorithm) else {
        return UNSUPPORTED;
    };
    // The hash over signedAttrs is digestAlgorithm (RFC 5652 §5.4); when the
    // signature algorithm names another one, that is tried second. PKCS#1 v1.5
    // binds the hash OID in DigestInfo, so every supported hash is tried: one
    // that verifies is what the signer really used, whatever the labels say
    // (a mislabelled authentic signature must not read as invalid).
    let hashes: Vec<Hash> = match scheme {
        Scheme::Pkcs1(named) => {
            let mut hashes = vec![digest_hash];
            for hash in named.into_iter().chain(ALL_HASHES) {
                if !hashes.contains(&hash) {
                    hashes.push(hash);
                }
            }
            hashes
        }
        // ECDSA does not bind the hash, but a hash that verifies still proves
        // the key signed these attributes: a forger would need a preimage of
        // a value it chose. Tried in the same order as PKCS#1.
        Scheme::Ecdsa(named) => {
            let mut hashes = vec![digest_hash];
            for hash in std::iter::once(named).chain(ALL_HASHES) {
                if !hashes.contains(&hash) {
                    hashes.push(hash);
                }
            }
            hashes
        }
        Scheme::Pss { hash, .. } if hash == digest_hash => vec![hash],
        // RFC 4056 §3: the PSS hash is the digestAlgorithm; a mismatch is not
        // something this check can interpret.
        Scheme::Pss { .. } => return UNSUPPORTED,
    };

    // The certificates SET is not signed: anyone can prepend a certificate
    // with the signer's issuer and serial and another key. Every match is
    // tried; `Mismatch` only when every one was fully evaluated and none
    // verified.
    let matching: Vec<&(&[u8], Certificate)> = certificates
        .iter()
        .filter(|(_, cert)| identifies(&info.sid, cert))
        .collect();
    if matching.is_empty() {
        return CmsOutcome::Unverifiable {
            reason: "no_signer_certificate",
        };
    }
    let signer = Signer {
        info: &info,
        digest_hash,
        scheme,
        hashes: &hashes,
    };
    let mut digest_matches: Option<bool> = None;
    let mut unverifiable: Option<CmsOutcome> = None;
    let mut mismatch: Option<CmsOutcome> = None;
    for (cert_der, cert) in matching.iter().take(MAX_SIGNER_CANDIDATES) {
        match verify_with_certificate(
            original,
            rewrote,
            raw,
            &signer,
            cert_der,
            cert,
            content,
            &mut digest_matches,
        ) {
            ok @ CmsOutcome::Ok(_) => return ok,
            outcome @ CmsOutcome::Mismatch { .. } => {
                mismatch.get_or_insert(outcome);
            }
            outcome => {
                unverifiable.get_or_insert(outcome);
            }
        }
    }
    if matching.len() > MAX_SIGNER_CANDIDATES {
        unverifiable.get_or_insert(MALFORMED);
    }
    unverifiable.or(mismatch).unwrap_or(MALFORMED)
}

/// What one SignerInfo declares, resolved once for all its candidate
/// certificates.
struct Signer<'a> {
    info: &'a SignerInfo,
    digest_hash: Hash,
    scheme: Scheme,
    hashes: &'a [Hash],
}

/// Checks one SignerInfo against one certificate that matches its
/// identifier. `digest_matches` memoises the content digest comparison,
/// which does not depend on the certificate.
#[allow(clippy::too_many_arguments)]
fn verify_with_certificate(
    original: &[u8],
    rewrote: bool,
    raw: &[u8],
    signer: &Signer<'_>,
    cert_der: &[u8],
    cert: &Certificate,
    content: &[u8],
    digest_matches: &mut Option<bool>,
) -> CmsOutcome {
    let Signer {
        info,
        digest_hash,
        scheme,
        hashes,
    } = *signer;
    let key = match public_key(cert) {
        Ok(key) => key,
        Err(outcome) => return outcome,
    };
    let key_fits_scheme = matches!(
        (&key, scheme),
        (PublicKey::Rsa(_), Scheme::Pkcs1(_) | Scheme::Pss { .. })
            | (PublicKey::P256(_) | PublicKey::P384(_), Scheme::Ecdsa(_))
    );
    if !key_fits_scheme {
        return UNSUPPORTED;
    }

    let (Some(attrs), Ok(Some(attrs_tlv))) = (info.signed_attrs.as_ref(), signed_attrs_tlv(raw))
    else {
        return CmsOutcome::Unverifiable {
            reason: "no_signed_attributes",
        };
    };
    let Some(message_digest) = single_value(attrs, &oid::MESSAGE_DIGEST)
        .and_then(|value| value.decode_as::<OctetString>().ok())
    else {
        return MALFORMED;
    };
    let signing_time = single_value(attrs, &oid::SIGNING_TIME)
        .and_then(|value| {
            // Time ::= CHOICE { utcTime, generalTime }
            match value.decode_as::<UtcTime>() {
                Ok(time) => Some(time.to_unix_duration()),
                Err(_) => value
                    .decode_as::<GeneralizedTime>()
                    .ok()
                    .map(|t| t.to_unix_duration()),
            }
        })
        .and_then(|since_epoch| i64::try_from(since_epoch.as_secs()).ok());

    // A failure on bytes that `to_der` rewrote may be the normaliser's doing,
    // not tampering: it must never read as "invalid".
    let mismatch = |what: &'static str| {
        if rewrote && !(contains(original, attrs_tlv) && contains(original, cert_der)) {
            MALFORMED
        } else {
            CmsOutcome::Mismatch { what }
        }
    };

    // A value of the wrong length means the signer used another hash than the
    // one it declares: a non-conforming signer, not a tampered content.
    if message_digest.as_bytes().len() != digest_hash.output_len() {
        return MALFORMED;
    }
    let digest_ok = *digest_matches
        .get_or_insert_with(|| digest_hash.digest(&[content]) == message_digest.as_bytes());
    if !digest_ok {
        return mismatch("digest");
    }

    // signedAttrs are signed as a SET OF (tag 0x31), not with their [0] tag.
    let Some(attrs_value) = attrs_tlv.get(1..) else {
        return MALFORMED;
    };
    let signed: [&[u8]; 2] = [&[TAG_SET], attrs_value];
    match check_signature(&key, scheme, hashes, &signed, info.signature.as_bytes()) {
        SignatureCheck::Valid => CmsOutcome::Ok(SignerInfoOk {
            signer_cert_der: cert_der.to_vec(),
            carried_certs_der: Vec::new(),
            signing_time,
            digest: digest_hash.name(),
        }),
        SignatureCheck::Invalid => mismatch("signature"),
        SignatureCheck::Undecodable => MALFORMED,
    }
}

/// The only value of the only attribute of type `attr_type`.
fn single_value<'a>(
    attrs: &'a x509_cert::attr::Attributes,
    attr_type: &ObjectIdentifier,
) -> Option<&'a der::Any> {
    let mut matching = attrs.iter().filter(|attr| attr.oid == *attr_type);
    let attr = matching.next()?;
    if matching.next().is_some() {
        return None;
    }
    match attr.values.as_slice() {
        [value] => Some(value),
        _ => None,
    }
}

fn identifies(sid: &SignerIdentifier, cert: &Certificate) -> bool {
    let tbs = &cert.tbs_certificate;
    match sid {
        SignerIdentifier::IssuerAndSerialNumber(id) => {
            id.issuer == tbs.issuer && id.serial_number == tbs.serial_number
        }
        SignerIdentifier::SubjectKeyIdentifier(ski) => tbs
            .extensions
            .iter()
            .flatten()
            .filter(|ext| ext.extn_id == oid::SUBJECT_KEY_ID)
            .filter_map(|ext| SubjectKeyIdentifier::from_der(ext.extn_value.as_bytes()).ok())
            .any(|found| found.0.as_bytes() == ski.0.as_bytes()),
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    needle.is_empty()
        || haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use rsa::pkcs8::DecodePrivateKey;
    use rsa::RsaPrivateKey;
    use std::ops::Range;

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pec/");

    const PART: &[u8] = include_bytes!("../../tests/fixtures/pec/envelope-signed-part.eml");
    const RSA_SHA256: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-rsa-sha256.der");
    const RSA_SHA256_BER: &[u8] =
        include_bytes!("../../tests/fixtures/pec/detached-rsa-sha256-ber.der");
    const RSA_SHA512: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-rsa-sha512.der");
    const RSA_SHA1: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-rsa-sha1.der");
    const RSA_PSS: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-rsa-pss.der");
    const RSA_KEYID: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-rsa-keyid.der");
    const P256: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-p256.der");
    const P384: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-p384.der");
    const P384_SHA1: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-p384-sha1.der");
    const P521: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-p521.der");
    const OTHER: &[u8] = include_bytes!("../../tests/fixtures/pec/detached-other.der");
    const STREAM_ATTACHED: &[u8] = include_bytes!("../../tests/fixtures/pec/stream-signed.der");
    const STREAM_CONTENT: &[u8] = include_bytes!("../../tests/fixtures/pec/content.txt");

    fn pem_body(name: &str) -> Vec<u8> {
        let pem = std::fs::read_to_string(format!("{FIXTURES}{name}")).unwrap();
        let body: String = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        base64::engine::general_purpose::STANDARD
            .decode(body)
            .unwrap()
    }

    fn provider_key() -> RsaPrivateKey {
        let pem = std::fs::read_to_string(format!("{FIXTURES}provider.key")).unwrap();
        RsaPrivateKey::from_pkcs8_pem(&pem).unwrap()
    }

    /// Where `slice` (borrowed from `buf`) sits in `buf`.
    fn range_in(buf: &[u8], slice: &[u8]) -> Range<usize> {
        let start = slice.as_ptr() as usize - buf.as_ptr() as usize;
        assert!(start + slice.len() <= buf.len());
        start..start + slice.len()
    }

    fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack
            .windows(needle.len())
            .position(|window| window == needle)
    }

    /// The fields of the (only) SignerInfo of a DER signature.
    fn signer_fields(cms: &[u8]) -> Vec<&[u8]> {
        let parts = split_signed_data(cms).unwrap();
        assert_eq!(parts.signer_infos.len(), 1);
        children(parts.signer_infos[0], TAG_SEQUENCE).unwrap()
    }

    /// Range of the signature value of the only SignerInfo of a DER signature.
    fn signature_value_range(cms: &[u8]) -> Range<usize> {
        let fields = signer_fields(cms);
        let value = value_of(fields[5], TAG_OCTET_STRING).unwrap();
        range_in(cms, value)
    }

    /// Re-signs the signedAttrs of `cms` (DER, provider RSA key, PKCS#1 v1.5)
    /// over the bytes as they are now, with `hash`.
    fn resign(cms: &mut [u8], hash: Hash) {
        let fields = signer_fields(cms);
        let attrs = fields[3];
        let hashed = hash.digest(&[&[TAG_SET], &attrs[1..]]);
        let sig_range = signature_value_range(cms);
        let padding = Pkcs1v15Sign {
            hash_len: Some(hash.output_len()),
            prefix: hash.digest_info_prefixes()[0].into(),
        };
        let signature = provider_key().sign(padding, &hashed).unwrap();
        assert_eq!(signature.len(), sig_range.len());
        cms[sig_range].copy_from_slice(&signature);
    }

    /// Every constructed element re-encoded with an indefinite length.
    fn all_indefinite(tlv: &[u8], out: &mut Vec<u8>) {
        if tlv[0] & 0x20 == 0 {
            out.extend_from_slice(tlv);
            return;
        }
        let mut reader = SliceReader::new(tlv).unwrap();
        let header = Header::decode(&mut reader).unwrap();
        let value = reader.read_slice(header.length).unwrap();
        out.extend_from_slice(&[tlv[0], 0x80]);
        let mut reader = SliceReader::new(value).unwrap();
        while !reader.is_finished() {
            all_indefinite(reader.tlv_bytes().unwrap(), out);
        }
        out.extend_from_slice(&[0, 0]);
    }

    fn expect_ok(outcome: CmsOutcome) -> SignerInfoOk {
        match outcome {
            CmsOutcome::Ok(ok) => ok,
            other => panic!("expected Ok, got {other:?}"),
        }
    }

    #[test]
    fn valid_rsa_sha256_detached_is_ok() {
        let ok = expect_ok(verify_detached(RSA_SHA256, PART));
        assert_eq!(ok.digest, "sha256");
        assert_eq!(ok.signer_cert_der, pem_body("provider.pem"));
        assert_eq!(ok.carried_certs_der.len(), 2);
        assert!(ok
            .carried_certs_der
            .contains(&pem_body("intermediate-ca.pem")));
        assert!(ok.carried_certs_der.contains(&ok.signer_cert_der));
        // Generated after 2026-01-01 and before the leaf expires (2045).
        let signed_at = ok.signing_time.expect("signingTime");
        assert!(
            (1_767_225_600..2_366_841_600).contains(&signed_at),
            "{signed_at}"
        );
    }

    #[test]
    fn valid_rsa_sha512_is_ok() {
        assert_eq!(
            expect_ok(verify_detached(RSA_SHA512, PART)).digest,
            "sha512"
        );
    }

    #[test]
    fn valid_rsa_pss_is_ok() {
        assert_eq!(expect_ok(verify_detached(RSA_PSS, PART)).digest, "sha256");
    }

    #[test]
    fn valid_p256_is_ok() {
        let ok = expect_ok(verify_detached(P256, PART));
        assert_eq!(ok.signer_cert_der, pem_body("provider-p256.pem"));
    }

    #[test]
    fn signer_by_subject_key_identifier_is_ok() {
        let ok = expect_ok(verify_detached(RSA_KEYID, PART));
        assert_eq!(ok.signer_cert_der, pem_body("provider.pem"));
    }

    #[test]
    fn other_signer_is_ok_at_cms_level() {
        // Who signed is the chain check's business (Task 4), not this one's.
        let ok = expect_ok(verify_detached(OTHER, PART));
        assert_eq!(ok.signer_cert_der, pem_body("other.pem"));
    }

    #[test]
    fn ber_detached_is_ok() {
        assert!(matches!(ber::to_der(RSA_SHA256_BER), Ok(Cow::Owned(_))));
        assert_eq!(
            expect_ok(verify_detached(RSA_SHA256_BER, PART)).digest,
            "sha256"
        );
    }

    #[test]
    fn ber_attached_returns_content_and_ok() {
        let (outcome, content) = verify_attached(STREAM_ATTACHED);
        expect_ok(outcome);
        assert_eq!(content.as_deref(), Some(STREAM_CONTENT));
    }

    #[test]
    fn detached_signature_has_no_attached_content() {
        assert_eq!(verify_attached(RSA_SHA256), (MALFORMED, None));
    }

    #[test]
    fn one_flipped_content_byte_is_digest_mismatch() {
        let mut content = PART.to_vec();
        content[40] ^= 0x01;
        assert_eq!(
            verify_detached(RSA_SHA256, &content),
            CmsOutcome::Mismatch { what: "digest" }
        );
        // A content with one byte more (e.g. the CRLF of the delimiter) too.
        let mut longer = PART.to_vec();
        longer.extend_from_slice(b"\r\n");
        assert_eq!(
            verify_detached(RSA_SHA256, &longer),
            CmsOutcome::Mismatch { what: "digest" }
        );
    }

    #[test]
    fn one_flipped_signature_byte_is_signature_mismatch() {
        let mut cms = RSA_SHA256.to_vec();
        let range = signature_value_range(&cms);
        cms[range.start + range.len() / 2] ^= 0x01;
        assert_eq!(
            verify_detached(&cms, PART),
            CmsOutcome::Mismatch { what: "signature" }
        );
    }

    #[test]
    fn one_flipped_signed_attribute_byte_is_signature_mismatch() {
        // signingTime's last digit: the attributes still parse, the signature
        // over them no longer verifies.
        let mut cms = RSA_SHA256.to_vec();
        let attrs = range_in(&cms, signer_fields(&cms)[3]);
        let z = attrs.start + find(&cms[attrs.clone()], b"Z").unwrap();
        cms[z - 1] = if cms[z - 1] == b'0' { b'1' } else { b'0' };
        assert_eq!(
            verify_detached(&cms, PART),
            CmsOutcome::Mismatch { what: "signature" }
        );
    }

    #[test]
    fn tampered_ber_signature_with_verbatim_signed_attrs_is_mismatch() {
        // Only the outer layers are indefinite-length: signedAttrs and the
        // signer certificate are verbatim, so a failure is real tampering.
        let normalised = ber::to_der(RSA_SHA256_BER).unwrap();
        let sig = &normalised[signature_value_range(&normalised)];
        let at = find(RSA_SHA256_BER, sig).unwrap();
        let mut cms = RSA_SHA256_BER.to_vec();
        cms[at + sig.len() / 2] ^= 0x01;
        assert_eq!(
            verify_detached(&cms, PART),
            CmsOutcome::Mismatch { what: "signature" }
        );
    }

    #[test]
    fn failure_on_bytes_rewritten_by_to_der_is_malformed_not_mismatch() {
        // Ruling 10: every constructed element indefinite-length, so the
        // signedAttrs that are hashed are bytes to_der produced, not received.
        let mut ber_all = Vec::new();
        all_indefinite(RSA_SHA256, &mut ber_all);
        assert_eq!(ber::to_der(&ber_all).unwrap().as_ref(), RSA_SHA256);
        expect_ok(verify_detached(&ber_all, PART));

        let mut tampered_der = RSA_SHA256.to_vec();
        let range = signature_value_range(&tampered_der);
        tampered_der[range.start + 7] ^= 0x01;
        let mut tampered = Vec::new();
        all_indefinite(&tampered_der, &mut tampered);
        assert_eq!(verify_detached(&tampered, PART), MALFORMED);

        let mut content = PART.to_vec();
        content[40] ^= 0x01;
        assert_eq!(verify_detached(&ber_all, &content), MALFORMED);
    }

    #[test]
    fn unsupported_digest_is_unverifiable() {
        // SignerInfo.digestAlgorithm rewritten to 1.2.3.4 (with a 4-byte OCTET
        // STRING parameter so that no length changes).
        let mut cms = RSA_SHA256.to_vec();
        let digest_alg = range_in(&cms, signer_fields(&cms)[2]);
        assert_eq!(digest_alg.len(), 13);
        cms[digest_alg].copy_from_slice(&[
            0x30, 0x0b, 0x06, 0x03, 0x2a, 0x03, 0x04, 0x04, 0x04, 0x00, 0x00, 0x00, 0x00,
        ]);
        assert_eq!(
            verify_detached(&cms, PART),
            CmsOutcome::Unverifiable {
                reason: "unsupported_algorithm"
            }
        );
    }

    #[test]
    fn p521_signer_is_unverifiable() {
        assert_eq!(
            verify_detached(P521, PART),
            CmsOutcome::Unverifiable {
                reason: "unsupported_algorithm"
            }
        );
    }

    #[test]
    fn truncated_cms_is_unverifiable() {
        assert_eq!(verify_detached(&RSA_SHA256[..100], PART), MALFORMED);
        assert_eq!(verify_detached(&RSA_SHA256_BER[..100], PART), MALFORMED);
        assert_eq!(verify_detached(&[], PART), MALFORMED);
        assert_eq!(verify_attached(&RSA_SHA256[..100]), (MALFORMED, None));
    }

    #[test]
    fn unknown_signer_is_no_signer_certificate() {
        // Last byte of the serial number in the SignerIdentifier.
        let mut cms = RSA_SHA256.to_vec();
        let sid = range_in(&cms, signer_fields(&cms)[1]);
        cms[sid.end - 1] ^= 0x01;
        assert_eq!(
            verify_detached(&cms, PART),
            CmsOutcome::Unverifiable {
                reason: "no_signer_certificate"
            }
        );
    }

    #[test]
    fn signed_attrs_hashed_from_original_bytes() {
        // signedAttrs put in non-DER order (reversed) and signed over exactly
        // those bytes: a re-encoding would sort them and break the signature.
        let mut cms = RSA_SHA256.to_vec();
        let fields = signer_fields(&cms);
        let attrs = fields[3].to_vec();
        let attrs_range = range_in(&cms, fields[3]);
        let value_range = range_in(&cms, value_of(fields[3], TAG_CONTEXT_0).unwrap());
        let mut reversed: Vec<u8> = Vec::new();
        for attr in children(fields[3], TAG_CONTEXT_0).unwrap().iter().rev() {
            reversed.extend_from_slice(attr);
        }
        assert_ne!(&cms[value_range.clone()], reversed.as_slice());
        cms[value_range].copy_from_slice(&reversed);
        resign(&mut cms, Hash::Sha256);
        assert_ne!(&cms[attrs_range], attrs.as_slice());

        let outcome = verify_detached(&cms, PART);
        assert!(
            matches!(outcome, CmsOutcome::Ok(_) | CmsOutcome::Unverifiable { .. }),
            "{outcome:?}"
        );
    }

    /// The real-provider case: digestAlgorithm sha1, signatureAlgorithm
    /// sha256WithRSAEncryption.
    fn sha1_digest_with_sha256_with_rsa() -> Vec<u8> {
        let mut cms = RSA_SHA1.to_vec();
        let sig_alg = range_in(&cms, signer_fields(&cms)[4]);
        let rsa_encryption = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
        let at = sig_alg.start + find(&cms[sig_alg], &rsa_encryption).unwrap();
        cms[at + rsa_encryption.len() - 1] = 0x0b; // ...1.1.11 = sha256WithRSAEncryption
        cms
    }

    #[test]
    fn sha1_digest_with_sha256_signature_algorithm_is_ok() {
        // Signature hashed with the hash the signatureAlgorithm names.
        let mut cms = sha1_digest_with_sha256_with_rsa();
        resign(&mut cms, Hash::Sha256);
        assert_eq!(expect_ok(verify_detached(&cms, PART)).digest, "sha1");

        // Signature hashed with digestAlgorithm (RFC 5652 §5.4).
        let cms = sha1_digest_with_sha256_with_rsa();
        assert_eq!(expect_ok(verify_detached(&cms, PART)).digest, "sha1");
    }

    #[test]
    fn pkcs1_signature_with_an_unnamed_hash_is_ok() {
        // Signed with sha512: neither digestAlgorithm (sha1) nor the hash the
        // signatureAlgorithm names (sha256). Authentic, only mislabelled.
        let mut cms = sha1_digest_with_sha256_with_rsa();
        resign(&mut cms, Hash::Sha512);
        assert_eq!(expect_ok(verify_detached(&cms, PART)).digest, "sha1");

        // rsaEncryption + digestAlgorithm sha1, signed with sha256.
        let mut cms = RSA_SHA1.to_vec();
        resign(&mut cms, Hash::Sha256);
        assert_eq!(expect_ok(verify_detached(&cms, PART)).digest, "sha1");

        // Still a mismatch when it verifies under no hash at all.
        let range = signature_value_range(&cms);
        cms[range.start + 9] ^= 0x01;
        assert_eq!(
            verify_detached(&cms, PART),
            CmsOutcome::Mismatch { what: "signature" }
        );
    }

    #[test]
    fn valid_p384_is_ok() {
        assert_eq!(expect_ok(verify_detached(P384, PART)).digest, "sha384");
    }

    #[test]
    fn p384_with_sha1_shorter_than_half_the_field_is_ok() {
        // 20-byte hash < 24 bytes: the ecdsa crate refuses it unpadded.
        assert_eq!(expect_ok(verify_detached(P384_SHA1, PART)).digest, "sha1");
    }

    #[test]
    fn one_flipped_p256_signature_byte_is_signature_mismatch() {
        // Last byte of `s`: the value stays well-formed DER.
        let mut cms = P256.to_vec();
        let range = signature_value_range(&cms);
        cms[range.end - 1] ^= 0x01;
        assert_eq!(
            verify_detached(&cms, PART),
            CmsOutcome::Mismatch { what: "signature" }
        );
    }

    /// `cms` with the TLV `old` (unique in it) replaced by `new`, which may have
    /// another length: every constructed element is made indefinite-length so
    /// no enclosing length has to change.
    fn replace_tlv(cms: &[u8], old: &[u8], new: &[u8]) -> Vec<u8> {
        let mut whole = Vec::new();
        all_indefinite(cms, &mut whole);
        let mut old_indefinite = Vec::new();
        all_indefinite(old, &mut old_indefinite);
        let at = find(&whole, &old_indefinite).unwrap();
        assert!(find(&whole[at + 1..], &old_indefinite).is_none());
        let mut out = whole[..at].to_vec();
        out.extend_from_slice(new);
        out.extend_from_slice(&whole[at + old_indefinite.len()..]);
        out
    }

    /// `detached-rsa-pss.der` with its signatureAlgorithm patched by `patch`
    /// (same length).
    fn pss_patched(patch: impl Fn(&mut Vec<u8>)) -> Vec<u8> {
        let cms = RSA_PSS.to_vec();
        let mut sig_alg = signer_fields(&cms)[4].to_vec();
        patch(&mut sig_alg);
        replace_tlv(&cms, signer_fields(&cms)[4], &sig_alg)
    }

    const SHA256_OID: [u8; 9] = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
    const MGF1_OID: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x08];

    /// Offsets of every sha256 OID in a PSS AlgorithmIdentifier: [PSS hash, MGF1 hash].
    fn sha256_oids(sig_alg: &[u8]) -> Vec<usize> {
        let found: Vec<usize> = (0..sig_alg.len())
            .filter(|&i| sig_alg[i..].starts_with(&SHA256_OID))
            .collect();
        assert_eq!(found.len(), 2);
        found
    }

    fn assert_unsupported(cms: &[u8]) {
        assert_eq!(
            verify_detached(cms, PART),
            CmsOutcome::Unverifiable {
                reason: "unsupported_algorithm"
            }
        );
    }

    #[test]
    fn rsa_pss_with_odd_parameters_is_unverifiable() {
        // Sanity: the untouched re-framing still verifies.
        expect_ok(verify_detached(&pss_patched(|_| {}), PART));

        // MGF1 hash (sha512) != PSS hash (sha256).
        assert_unsupported(&pss_patched(|alg| {
            let mgf_hash = sha256_oids(alg)[1];
            alg[mgf_hash + 8] = 0x03;
        }));

        // PSS hash = MGF1 hash = sha512, digestAlgorithm sha256.
        assert_unsupported(&pss_patched(|alg| {
            for at in sha256_oids(alg) {
                alg[at + 8] = 0x03;
            }
        }));

        // Mask generator other than MGF1 (1.2.840.113549.1.1.9).
        assert_unsupported(&pss_patched(|alg| {
            let at = (0..alg.len())
                .find(|&i| alg[i..].starts_with(&MGF1_OID))
                .unwrap();
            alg[at + 8] = 0x09;
        }));

        // Parameters absent.
        let cms = RSA_PSS.to_vec();
        let no_params = [
            0x30, 0x0b, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0a,
        ];
        assert_unsupported(&replace_tlv(&cms, signer_fields(&cms)[4], &no_params));
    }

    /// A DER TLV (definite length).
    fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        let len = content.len();
        if len < 0x80 {
            out.push(len as u8);
        } else {
            let bytes: Vec<u8> = len
                .to_be_bytes()
                .into_iter()
                .skip_while(|&b| b == 0)
                .collect();
            out.push(0x80 | bytes.len() as u8);
            out.extend_from_slice(&bytes);
        }
        out.extend_from_slice(content);
        out
    }

    /// The constructed `parent` (tag `tag`) re-encoded in DER with child
    /// `index` replaced by `child`.
    fn with_child(parent: &[u8], tag: u8, index: usize, child: &[u8]) -> Vec<u8> {
        let content: Vec<u8> = children(parent, tag)
            .unwrap()
            .into_iter()
            .enumerate()
            .flat_map(|(i, c)| {
                if i == index {
                    child.to_vec()
                } else {
                    c.to_vec()
                }
            })
            .collect();
        tlv(tag, &content)
    }

    /// `cms` (DER) rebuilt with its certificates and SignerInfos replaced.
    fn rebuild(cms: &[u8], certs: &[Vec<u8>], signer_infos: &[Vec<u8>]) -> Vec<u8> {
        let content_info = children(cms, TAG_SEQUENCE).unwrap();
        let signed_data = children(content_info[1], TAG_CONTEXT_0).unwrap()[0];
        let fields = children(signed_data, TAG_SEQUENCE).unwrap();
        let last = fields.len() - 1; // signerInfos (digestAlgorithms is a SET too)
        let fields: Vec<Vec<u8>> = fields
            .into_iter()
            .enumerate()
            .map(|(i, field)| match field[0] {
                TAG_CONTEXT_0 if i > 1 => tlv(TAG_CONTEXT_0, &certs.concat()),
                TAG_SET if i == last => tlv(TAG_SET, &signer_infos.concat()),
                _ => field.to_vec(),
            })
            .collect();
        let signed_data = tlv(TAG_SEQUENCE, &fields.concat());
        let explicit = tlv(TAG_CONTEXT_0, &signed_data);
        tlv(
            TAG_SEQUENCE,
            &[content_info[0], explicit.as_slice()].concat(),
        )
    }

    fn certs_of(cms: &[u8]) -> Vec<Vec<u8>> {
        split_signed_data(cms)
            .unwrap()
            .certificates
            .iter()
            .map(|c| c.to_vec())
            .collect()
    }

    /// `provider.pem` (same issuer and serial) with the public key of `other`.
    fn provider_with_key_of(other: &str) -> Vec<u8> {
        let cert = pem_body("provider.pem");
        let other = pem_body(other);
        let other_spki =
            children(children(&other, TAG_SEQUENCE).unwrap()[0], TAG_SEQUENCE).unwrap()[6].to_vec();
        let tbs = children(&cert, TAG_SEQUENCE).unwrap()[0];
        let tbs = with_child(tbs, TAG_SEQUENCE, 6, &other_spki);
        with_child(&cert, TAG_SEQUENCE, 0, &tbs)
    }

    #[test]
    fn rebuild_is_identity_on_the_fixture() {
        let parts = split_signed_data(RSA_SHA256).unwrap();
        let infos: Vec<Vec<u8>> = parts.signer_infos.iter().map(|s| s.to_vec()).collect();
        assert!(rebuild(RSA_SHA256, &certs_of(RSA_SHA256), &infos) == RSA_SHA256);
    }

    #[test]
    fn every_certificate_matching_the_signer_identifier_is_tried() {
        let parts = split_signed_data(RSA_SHA256).unwrap();
        let infos: Vec<Vec<u8>> = parts.signer_infos.iter().map(|s| s.to_vec()).collect();
        let real = certs_of(RSA_SHA256);
        let other_key = provider_with_key_of("other.pem");
        let p521_key = provider_with_key_of("provider-p521.pem");
        assert_ne!(other_key, pem_body("provider.pem"));

        for fake in [&other_key, &p521_key] {
            // Prepended (found first) and appended: the real one still verifies.
            let mut prepended = vec![fake.clone()];
            prepended.extend(real.iter().cloned());
            let mut appended = real.clone();
            appended.push(fake.clone());
            for certs in [prepended, appended] {
                let ok = expect_ok(verify_detached(&rebuild(RSA_SHA256, &certs, &infos), PART));
                assert_eq!(ok.signer_cert_der, pem_body("provider.pem"));
            }
        }

        // Without the real certificate: a supported key that does not verify
        // is a mismatch, an unsupported one is no verdict.
        let others: Vec<Vec<u8>> = real
            .iter()
            .filter(|c| **c != pem_body("provider.pem"))
            .cloned()
            .collect();
        let only = |fake: &Vec<u8>| {
            let mut certs = vec![fake.clone()];
            certs.extend(others.iter().cloned());
            verify_detached(&rebuild(RSA_SHA256, &certs, &infos), PART)
        };
        assert_eq!(only(&other_key), CmsOutcome::Mismatch { what: "signature" });
        assert_eq!(
            only(&p521_key),
            CmsOutcome::Unverifiable {
                reason: "unsupported_algorithm"
            }
        );
        // Both fakes: one could not be evaluated, so no mismatch verdict.
        let mut both = vec![other_key.clone(), p521_key.clone()];
        both.extend(others.iter().cloned());
        assert_eq!(
            verify_detached(&rebuild(RSA_SHA256, &both, &infos), PART),
            CmsOutcome::Unverifiable {
                reason: "unsupported_algorithm"
            }
        );
    }

    #[test]
    fn verdict_does_not_depend_on_signer_info_order() {
        let certs = certs_of(RSA_SHA256);
        let authentic = split_signed_data(RSA_SHA256).unwrap().signer_infos[0].to_vec();

        // Authentic, but with a digestAlgorithm this check cannot evaluate.
        let mut unsupported = authentic.clone();
        let fields = children(&authentic, TAG_SEQUENCE).unwrap();
        let digest_alg = range_in(&authentic, fields[2]);
        unsupported[digest_alg].copy_from_slice(&[
            0x30, 0x0b, 0x06, 0x03, 0x2a, 0x03, 0x04, 0x04, 0x04, 0x00, 0x00, 0x00, 0x00,
        ]);
        // Junk: the authentic SignerInfo with a flipped signature byte.
        let mut junk = authentic.clone();
        let sig = range_in(&authentic, value_of(fields[5], TAG_OCTET_STRING).unwrap());
        junk[sig.start + 9] ^= 0x01;
        // A signer whose certificate is not carried.
        let mut no_cert = authentic.clone();
        let sid = range_in(&authentic, fields[1]);
        no_cert[sid.end - 1] ^= 0x01;

        let verdict = |infos: &[&Vec<u8>]| {
            let infos: Vec<Vec<u8>> = infos.iter().map(|i| (*i).clone()).collect();
            verify_detached(&rebuild(RSA_SHA256, &certs, &infos), PART)
        };
        let unverifiable = CmsOutcome::Unverifiable {
            reason: "unsupported_algorithm",
        };
        assert_eq!(verdict(&[&unsupported, &junk]), unverifiable);
        assert_eq!(verdict(&[&junk, &unsupported]), unverifiable);
        expect_ok(verdict(&[&junk, &authentic]));
        expect_ok(verdict(&[&authentic, &junk]));
        // Every evaluable signer mismatched: still a mismatch.
        let mismatch = CmsOutcome::Mismatch { what: "signature" };
        assert_eq!(verdict(&[&no_cert, &junk]), mismatch);
        assert_eq!(verdict(&[&junk, &no_cert]), mismatch);
    }

    #[test]
    fn ecdsa_signature_with_an_unnamed_hash_is_ok() {
        use p256::ecdsa::signature::hazmat::PrehashSigner;
        use p256::pkcs8::DecodePrivateKey as _;

        let pem = std::fs::read_to_string(format!("{FIXTURES}provider-p256.key")).unwrap();
        let key = p256::ecdsa::SigningKey::from_pkcs8_pem(&pem).unwrap();
        let info = split_signed_data(P256).unwrap().signer_infos[0];
        let fields = children(info, TAG_SEQUENCE).unwrap();
        // ecdsa-with-SHA256 and digestAlgorithm sha256, signed with sha512.
        let hashed = Hash::Sha512.digest(&[&[TAG_SET], &fields[3][1..]]);
        let signature: p256::ecdsa::Signature = key.sign_prehash(&hashed).unwrap();
        let resign = |signature: &[u8]| {
            let info = with_child(info, TAG_SEQUENCE, 5, &tlv(TAG_OCTET_STRING, signature));
            rebuild(P256, &certs_of(P256), &[info])
        };
        let der_sig = signature.to_der();
        assert_eq!(
            expect_ok(verify_detached(&resign(der_sig.as_bytes()), PART)).digest,
            "sha256"
        );

        // Still a mismatch when it verifies under no hash at all.
        let mut bad = der_sig.as_bytes().to_vec();
        let last = bad.len() - 1;
        bad[last] ^= 0x01;
        assert_eq!(
            verify_detached(&resign(&bad), PART),
            CmsOutcome::Mismatch { what: "signature" }
        );
    }
}
