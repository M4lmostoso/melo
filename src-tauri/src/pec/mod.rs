//! Verification of the S/MIME signature on PEC (Italian certified email)
//! envelopes and receipts.

pub mod ber;
pub mod chain;
pub mod cms_verify;
pub mod command;
pub mod mime_raw;
pub mod trust_list;

/// What [`command::pec_verify_message`] found. Any doubt is `Unverifiable`;
/// `InvalidSignature` means the digest or the signature provably does not match.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PecVerdict {
    Valid {
        /// The signer certificate's subject `O`, else its `CN`.
        provider: String,
        /// The envelope `From` address.
        signer_email: String,
        /// The `signingTime` attribute, in unix seconds.
        signed_at: Option<i64>,
        /// "sha1" | "sha256" | "sha384" | "sha512"
        digest: String,
        /// The signed part was verified after `LF` → `CRLF`.
        canonicalized: bool,
        /// "cache" | "network" | "bundled"
        trust_source: String,
    },
    InvalidSignature {
        /// "digest" | "signature"
        what: String,
    },
    UntrustedCertificate {
        /// See [`chain::ChainOutcome::Untrusted`].
        problems: Vec<String>,
        /// The addresses the signer certificate lists, lowercased.
        signer_emails: Vec<String>,
        /// The signer certificate's issuer name.
        issuer: String,
    },
    Unverifiable {
        /// "fetch_failed" | "too_large" | "not_signed" | "malformed" |
        /// "unsupported_algorithm" | "no_signer_certificate" |
        /// "no_signed_attributes" | "no_trust_list" | "no_from" |
        /// "chain_too_complex" | "message_changed"
        reason: String,
    },
}
