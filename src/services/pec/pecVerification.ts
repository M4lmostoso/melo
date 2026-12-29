/**
 * PEC envelope signature verification: who gets a badge, the per-message
 * verdict cache and the call into Rust (`pec_verify_message`).
 */

import { normalizeMessageKey } from "../commitments/scanner";
import { getAccount } from "../db/accounts";
import { getDb } from "../db/connection";
import { buildFreshImapConfig } from "../imap/freshImapConfig";
import { isInternalPlaceholderId } from "../imap/syntheticMessageId";
import { pecVerifyMessage } from "../imap/tauriCommands";

export type PecSignatureFailure = "digest" | "signature";

export type PecCertificateProblem =
  | "unknown_issuer"
  | "other_address"
  | "not_pec_provider_ca"
  | "expired_at_signing"
  | "not_yet_valid_at_signing";

export type PecUnverifiableReason =
  | "fetch_failed"
  | "too_large"
  | "not_signed"
  | "malformed"
  | "unsupported_algorithm"
  | "no_signer_certificate"
  | "no_signed_attributes"
  | "no_trust_list"
  | "no_from"
  | "chain_too_complex"
  | "message_changed";

export type PecTrustSource = "cache" | "network" | "bundled";

export type PecVerdict =
  | {
      status: "valid";
      provider: string;
      signer_email: string;
      signed_at: number | null;
      digest: string;
      canonicalized: boolean;
      trust_source: PecTrustSource;
    }
  | { status: "invalid_signature"; what: PecSignatureFailure }
  | {
      status: "untrusted_certificate";
      problems: PecCertificateProblem[];
      signer_emails: string[];
      issuer: string;
    }
  | { status: "unverifiable"; reason: PecUnverifiableReason };

/** Above this size verification waits for a click instead of running on open. */
const AUTO_VERIFY_MAX_BYTES = 25 * 1024 * 1024;

/** How long a negative verdict is believed (a `valid` one never expires). */
const NEGATIVE_TTL_SECONDS = 7 * 86400;

/**
 * What tells apart two messages that have had the same id: the id is folder +
 * UID, which a UIDVALIDITY change or UID reuse hands to another message.
 */
export interface PecMessageRef {
  id: string;
  message_id_header: string | null;
  raw_size: number | null;
}

function fingerprint(msg: Omit<PecMessageRef, "id">): string {
  return `${normalizeMessageKey(msg.message_id_header, "")}\n${msg.raw_size}`;
}

export function isPecVerifiable(
  msg: { from_address: string | null; imap_uid: number | null; imap_folder: string | null },
  account: { provider: string; pec_enabled: number },
): boolean {
  return (
    account.provider === "imap" &&
    account.pec_enabled === 1 &&
    !!msg.from_address?.toLowerCase().startsWith("posta-certificata@") &&
    msg.imap_uid !== null &&
    !!msg.imap_folder
  );
}

export function shouldAutoVerify(rawSize: number | null): boolean {
  return rawSize === null || rawSize <= AUTO_VERIFY_MAX_BYTES;
}

export async function getCachedPecVerdict(msg: PecMessageRef): Promise<PecVerdict | null> {
  if (!normalizeMessageKey(msg.message_id_header, "") && msg.raw_size === null) return null;
  const db = await getDb();
  const [row] = await db.select<
    {
      status: string;
      detail_json: string;
      verified_at: number;
      message_id_header: string | null;
      raw_size: number | null;
    }[]
  >(
    `SELECT status, detail_json, verified_at, message_id_header, raw_size
       FROM pec_verifications WHERE message_id = $1`,
    [msg.id],
  );
  if (!row) return null;
  if (fingerprint(row) !== fingerprint(msg)) return null;
  const expired = Math.floor(Date.now() / 1000) - row.verified_at > NEGATIVE_TTL_SECONDS;
  if (row.status !== "valid" && expired) return null;
  try {
    return JSON.parse(row.detail_json) as PecVerdict;
  } catch {
    return null;
  }
}

/** The reader can render a message twice: both renders share one fetch. */
const inFlight = new Map<string, Promise<PecVerdict>>();

/** Verifies on the server's bytes, then caches the verdict. Never rejects. */
export function verifyPecMessage(msg: PecMessageRef, accountId: string): Promise<PecVerdict> {
  const key = `${accountId}\n${msg.id}\n${fingerprint(msg)}`;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = runVerification(msg, accountId).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

async function runVerification(msg: PecMessageRef, accountId: string): Promise<PecVerdict> {
  let verdict: PecVerdict;
  try {
    const account = await getAccount(accountId);
    const db = await getDb();
    const [message] = await db.select<
      {
        imap_uid: number | null;
        imap_folder: string | null;
        message_id_header: string | null;
        raw_size: number | null;
      }[]
    >(
      `SELECT imap_uid, imap_folder, message_id_header, raw_size
         FROM messages WHERE account_id = $1 AND id = $2`,
      [accountId, msg.id],
    );
    // A row that now holds another message would have its verdict filed under this one.
    if (
      !account ||
      message?.imap_uid == null ||
      !message.imap_folder ||
      fingerprint(message) !== fingerprint(msg)
    ) {
      return { status: "unverifiable", reason: "fetch_failed" };
    }
    const config = await buildFreshImapConfig(account);
    // A placeholder id was minted by Melo: the message on the server has none.
    const expectedId = isInternalPlaceholderId(msg.message_id_header) ? null : msg.message_id_header;
    verdict = await pecVerifyMessage(
      config,
      message.imap_folder,
      message.imap_uid,
      expectedId || null,
      msg.raw_size,
    );
  } catch (err) {
    console.warn("[pec] verification could not run", err);
    return { status: "unverifiable", reason: "fetch_failed" };
  }

  // "Cannot verify" is about this attempt, not about the message: never cached.
  if (verdict.status !== "unverifiable") {
    try {
      const db = await getDb();
      await db.execute(
        `INSERT OR REPLACE INTO pec_verifications
           (message_id, account_id, status, detail_json, verified_at, message_id_header, raw_size)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          msg.id,
          accountId,
          verdict.status,
          JSON.stringify(verdict),
          Math.floor(Date.now() / 1000),
          msg.message_id_header,
          msg.raw_size,
        ],
      );
    } catch (err) {
      console.warn("[pec] verdict not cached", err);
    }
  }
  return verdict;
}
