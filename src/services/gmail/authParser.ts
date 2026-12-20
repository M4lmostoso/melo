export interface AuthVerdict {
  result: string;
  detail: string | null;
}

export interface AuthResult {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
  aggregate: "pass" | "warning" | "fail" | "unknown";
}

/**
 * Parse a single auth mechanism result from the Authentication-Results header value.
 * Matches patterns like: spf=pass (detail text)
 */
function parseVerdict(headerValue: string, mechanism: string): AuthVerdict | null {
  // Match mechanism=result, optionally followed by parenthetical details
  // Use case-insensitive matching and allow whitespace/newlines
  const normalized = headerValue.replace(/\r?\n\s*/g, " ");
  const regex = new RegExp(
    `${mechanism}\\s*=\\s*(\\w+)(?:\\s*\\(([^)]+)\\))?`,
    "i",
  );
  const match = normalized.match(regex);
  if (!match) return null;
  return {
    result: match[1]!.toLowerCase(),
    detail: match[2]?.trim() ?? null,
  };
}

/**
 * Parse SPF result from Received-SPF header as a fallback.
 * Format: "pass (detail text) ..." or just "pass ..."
 */
function parseReceivedSpf(headerValue: string): AuthVerdict | null {
  const normalized = headerValue.replace(/\r?\n\s*/g, " ").trim();
  const match = normalized.match(/^(\w+)(?:\s*\(([^)]+)\))?/i);
  if (!match) return null;
  return {
    result: match[1]!.toLowerCase(),
    detail: match[2]?.trim() ?? null,
  };
}

function unknownVerdict(): AuthVerdict {
  return { result: "unknown", detail: null };
}

/**
 * Compute the aggregate verdict from individual results.
 *
 * - pass: DMARC passes, OR all three pass, OR (no DMARC verdict) a passing
 *   DKIM signature from the sender's own domain — the alignment check DMARC
 *   itself would make. Corporate gateways (mail.termomeccanica.com) report
 *   DKIM alone; without this rule 83% of IMAP mail showed an orange shield.
 * - fail: DMARC fails, OR both SPF and DKIM fail
 * - warning: mixed results (some pass, some don't)
 * - unknown: no meaningful data
 */
function computeAggregate(
  spf: AuthVerdict,
  dkim: AuthVerdict,
  dmarc: AuthVerdict,
  dkimAligned: boolean,
): "pass" | "warning" | "fail" | "unknown" {
  const dmarcResult = dmarc.result;
  const spfResult = spf.result;
  const dkimResult = dkim.result;

  // If DMARC passes, aggregate is pass
  if (dmarcResult === "pass") return "pass";

  // If DMARC explicitly fails, aggregate is fail
  if (dmarcResult === "fail") return "fail";

  // If both SPF and DKIM fail, aggregate is fail
  const spfFailed = spfResult === "fail" || spfResult === "hardfail";
  const dkimFailed = dkimResult === "fail" || dkimResult === "hardfail";
  if (spfFailed && dkimFailed) return "fail";

  // If all are unknown, aggregate is unknown
  if (
    spfResult === "unknown" &&
    dkimResult === "unknown" &&
    dmarcResult === "unknown"
  ) {
    return "unknown";
  }

  // If all known results pass
  const spfPassed = spfResult === "pass";
  const dkimPassed = dkimResult === "pass";
  const dmarcUnknown = dmarcResult === "unknown";

  if (spfPassed && dkimPassed && dmarcUnknown) return "pass";

  // No DMARC verdict (absent or no policy published), but DKIM passed for the
  // From domain: that is DMARC's own alignment test, passed.
  if (dkimAligned && (dmarcUnknown || dmarcResult === "none")) return "pass";

  // Mixed results
  return "warning";
}

/**
 * Parse email authentication results from message headers.
 *
 * Tries these headers in order:
 * 1. Authentication-Results
 * 2. ARC-Authentication-Results
 * 3. Received-SPF (SPF only fallback)
 *
 * Returns null if no authentication headers are found at all.
 */
export function parseAuthenticationResults(
  headers: { name: string; value: string }[],
  fromAddress?: string | null,
): AuthResult | null {
  // Try Authentication-Results first
  const authResultsHeader = headers.find(
    (h) => h.name.toLowerCase() === "authentication-results",
  );

  // Fallback to ARC-Authentication-Results
  const arcHeader =
    authResultsHeader ??
    headers.find(
      (h) => h.name.toLowerCase() === "arc-authentication-results",
    );

  // Fallback to Received-SPF for SPF only
  const receivedSpfHeader = headers.find(
    (h) => h.name.toLowerCase() === "received-spf",
  );

  // No auth headers at all
  if (!arcHeader && !receivedSpfHeader) return null;

  let spf: AuthVerdict = unknownVerdict();
  let dkim: AuthVerdict = unknownVerdict();
  let dmarc: AuthVerdict = unknownVerdict();
  let dkimAligned = false;

  if (arcHeader) {
    const headerValue = arcHeader.value;
    dkimAligned = hasAlignedDkimPass(headerValue, fromAddress);

    spf = parseVerdict(headerValue, "spf") ?? unknownVerdict();

    // For DKIM, there might be multiple results. If any passes, consider it a pass.
    const normalized = headerValue.replace(/\r?\n\s*/g, " ");
    const dkimMatches = [...normalized.matchAll(/dkim\s*=\s*(\w+)(?:\s*\(([^)]+)\))?/gi)];
    if (dkimMatches.length > 0) {
      const hasPass = dkimMatches.some((m) => m[1]!.toLowerCase() === "pass");
      if (hasPass) {
        const passMatch = dkimMatches.find((m) => m[1]!.toLowerCase() === "pass");
        dkim = {
          result: "pass",
          detail: passMatch?.[2]?.trim() ?? null,
        };
      } else {
        // Use the first result
        dkim = {
          result: dkimMatches[0]![1]!.toLowerCase(),
          detail: dkimMatches[0]![2]?.trim() ?? null,
        };
      }
    }

    dmarc = parseVerdict(headerValue, "dmarc") ?? unknownVerdict();
  } else if (receivedSpfHeader) {
    // Only SPF info available
    spf = parseReceivedSpf(receivedSpfHeader.value) ?? unknownVerdict();
  }

  const aggregate = computeAggregate(spf, dkim, dmarc, dkimAligned);

  return { spf, dkim, dmarc, aggregate };
}

function domainOf(address: string | null | undefined): string | null {
  if (!address) return null;
  const at = address.lastIndexOf("@");
  if (at < 0) return null;
  const domain = address.slice(at + 1).replace(/[>\s]+$/, "").toLowerCase();
  return domain || null;
}

/**
 * True when one `dkim=pass` result signed for the From domain, with relaxed
 * alignment: the signing domain equals it, or one is a subdomain of the other
 * (`emails.ups.com` signing for `ups.com`). A pass for an unrelated domain
 * (a relay such as `aruba.it`, a tenant's `onmicrosoft.com`) does not count.
 */
function hasAlignedDkimPass(headerValue: string, fromAddress?: string | null): boolean {
  const from = domainOf(fromAddress);
  if (!from) return false;
  const normalized = headerValue.replace(/\r?\n\s*/g, " ");
  return normalized.split(";").some((segment) => {
    if (!/^\s*dkim\s*=\s*pass\b/i.test(segment)) return false;
    const d = segment.match(/header\.d\s*=\s*([\w.-]+)/i)?.[1]?.toLowerCase();
    if (!d) return false;
    return d === from || from.endsWith(`.${d}`) || d.endsWith(`.${from}`);
  });
}

/**
 * Parse the raw value of an `Authentication-Results` header, as the IMAP sync
 * stores it (Rust writes the header text, not the parsed JSON Gmail stores).
 */
export function parseAuthResultsHeaderValue(
  value: string,
  fromAddress?: string | null,
): AuthResult | null {
  if (!value.trim()) return null;
  return parseAuthenticationResults([{ name: "Authentication-Results", value }], fromAddress);
}

/**
 * Read `messages.auth_results` whatever its format: Gmail rows hold the parsed
 * JSON, IMAP rows written by the Rust sink hold the raw header text. Reading
 * only the JSON form left every IMAP sender without the auth badge and the
 * failed-authentication banner.
 */
export function readStoredAuthResult(
  stored: string | null,
  fromAddress?: string | null,
): AuthResult | null {
  if (!stored) return null;
  const trimmed = stored.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as AuthResult;
      return parsed && typeof parsed.aggregate === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  return parseAuthResultsHeaderValue(trimmed, fromAddress);
}
