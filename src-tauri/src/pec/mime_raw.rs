//! Cuts the signed parts of an S/MIME message out of the raw bytes.
//!
//! Nothing is parsed into a MIME tree and rebuilt: the signed part is a slice
//! of the buffer that was received. The one transformation is the RFC 8551
//! §3.1.1 canonicalisation (bare `LF` → `CRLF`), applied only when the part
//! holds a bare `LF`, and reported in [`SignedParts::canonicalized`].
//!
//! Headers are unfolded only to read them, never on the content.

use std::borrow::Cow;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

#[derive(Debug)]
pub struct SignedParts<'a> {
    /// The signed MIME part. `Borrowed` = untouched; `Owned` only after CRLF
    /// canonicalisation. Empty when `opaque`.
    pub content: Cow<'a, [u8]>,
    pub canonicalized: bool,
    /// The base64-decoded signature part (still BER if the sender sent BER).
    pub cms_der: Vec<u8>,
    /// `application/pkcs7-mime`: the content is inside `cms_der`.
    pub opaque: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct EnvelopeHeaders {
    /// The address of the single `From` mailbox.
    pub from: Option<String>,
    /// The `Date` header in unix seconds.
    pub date: Option<i64>,
    /// The single `Message-ID` header, as written.
    pub message_id: Option<String>,
}

pub fn envelope_headers(raw: &[u8]) -> EnvelopeHeaders {
    let headers = Headers::parse(split_entity(raw).0);
    // With two `From`, `Date` or `Message-ID` headers there is no telling which one is meant.
    EnvelopeHeaders {
        from: headers.single("from").ok().flatten().and_then(address_of),
        date: headers.single("date").ok().flatten().and_then(parse_date),
        message_id: headers
            .single("message-id")
            .ok()
            .flatten()
            .filter(|id| !id.is_empty())
            .map(str::to_string),
    }
}

/// Errors are "not_signed" | "malformed".
pub fn cut_signed(raw: &[u8]) -> Result<SignedParts<'_>, &'static str> {
    let (head, body) = split_entity(raw);
    let headers = Headers::parse(head);
    let Some(content_type) = headers.single("content-type")? else {
        return Err("not_signed");
    };
    let content_type = ContentType::parse(content_type);
    match content_type.media_type.as_str() {
        "multipart/signed" => cut_multipart(&content_type, body),
        "application/pkcs7-mime" | "application/x-pkcs7-mime" => {
            match content_type.param("smime-type") {
                Some(kind) if !kind.eq_ignore_ascii_case("signed-data") => Err("not_signed"),
                _ => Ok(SignedParts {
                    content: Cow::Borrowed(&[]),
                    canonicalized: false,
                    cms_der: decode_base64(body)?,
                    opaque: true,
                }),
            }
        }
        _ => Err("not_signed"),
    }
}

fn cut_multipart<'a>(
    content_type: &ContentType,
    body: &'a [u8],
) -> Result<SignedParts<'a>, &'static str> {
    match content_type.param("protocol") {
        Some(protocol)
            if protocol.eq_ignore_ascii_case("application/pkcs7-signature")
                || protocol.eq_ignore_ascii_case("application/x-pkcs7-signature") => {}
        Some(_) => return Err("not_signed"),
        None => return Err("malformed"),
    }
    let boundary = content_type
        .param("boundary")
        // RFC 2046 allows 70; the cap bounds the search over hostile input.
        .filter(|b| !b.is_empty() && b.len() <= 200)
        .ok_or("malformed")?;
    let (content, signature) = two_parts(body, boundary.as_bytes()).ok_or("malformed")?;
    let cms_der = decode_base64(split_entity(signature).1)?;
    let (content, canonicalized) = canonicalize(content);
    Ok(SignedParts {
        content,
        canonicalized,
        cms_der,
        opaque: false,
    })
}

// ---------------------------------------------------------------------------
// Lines and multipart delimiters (RFC 2046 §5.1.1)
// ---------------------------------------------------------------------------

struct Line<'a> {
    start: usize,
    /// Without the terminator.
    text: &'a [u8],
    /// Offset of the following line.
    next: usize,
}

fn lines(buf: &[u8]) -> impl Iterator<Item = Line<'_>> {
    let mut start = 0;
    buf.split_inclusive(|&b| b == b'\n').map(move |full| {
        let line = Line {
            start,
            text: trim_line_end(full),
            next: start + full.len(),
        };
        start = line.next;
        line
    })
}

/// Removes one trailing `CRLF` or `LF`.
fn trim_line_end(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

/// `Some(closing)` when the line is a delimiter of `boundary`.
fn delimiter(line: &[u8], boundary: &[u8]) -> Option<bool> {
    let rest = line.strip_prefix(b"--")?.strip_prefix(boundary)?;
    let (closing, padding) = match rest.strip_prefix(b"--") {
        Some(padding) => (true, padding),
        None => (false, rest),
    };
    padding
        .iter()
        .all(|b| matches!(b, b' ' | b'\t' | b'\r'))
        .then_some(closing)
}

/// The two parts of a `multipart/signed` body. The line end before a delimiter
/// belongs to the delimiter. `None` unless there are exactly two parts and the
/// closing delimiter, and when `--boundary` occurs nowhere in the unsigned
/// bytes (preamble, signature part, epilogue) other than as those delimiters:
/// the reader's MIME parser matches it mid-line too, and would split there.
fn two_parts<'a>(body: &'a [u8], boundary: &[u8]) -> Option<(&'a [u8], &'a [u8])> {
    let mut delimiters = lines(body)
        .filter_map(|line| delimiter(line.text, boundary).map(|closing| (line, closing)));
    let (first, false) = delimiters.next()? else {
        return None;
    };
    let (second, false) = delimiters.next()? else {
        return None;
    };
    let (third, true) = delimiters.next()? else {
        return None;
    };
    let marker = [b"--", boundary].concat();
    let unsigned = [
        body.get(..first.start)?,
        body.get(second.next..third.start)?,
        body.get(third.next..)?,
    ];
    if unsigned
        .iter()
        .any(|region| region.windows(marker.len()).any(|w| w == marker))
    {
        return None;
    }
    let part = |from: usize, to: usize| body.get(from..to).map(trim_line_end);
    Some((
        part(first.next, second.start)?,
        part(second.next, third.start)?,
    ))
}

/// RFC 8551 §3.1.1: bare `LF` → `CRLF`, only when there is a bare `LF`.
fn canonicalize(part: &[u8]) -> (Cow<'_, [u8]>, bool) {
    let mut previous = 0;
    let mut bare = 0;
    for &b in part {
        bare += usize::from(b == b'\n' && previous != b'\r');
        previous = b;
    }
    if bare == 0 {
        return (Cow::Borrowed(part), false);
    }
    let mut out = Vec::with_capacity(part.len() + bare);
    previous = 0;
    for &b in part {
        if b == b'\n' && previous != b'\r' {
            out.push(b'\r');
        }
        out.push(b);
        previous = b;
    }
    (Cow::Owned(out), true)
}

fn decode_base64(body: &[u8]) -> Result<Vec<u8>, &'static str> {
    let compact: Vec<u8> = body
        .iter()
        .copied()
        .filter(|b| !matches!(b, b'\r' | b'\n' | b'\t' | b' '))
        .collect();
    match STANDARD.decode(compact) {
        Ok(der) if !der.is_empty() => Ok(der),
        _ => Err("malformed"),
    }
}

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

/// Splits an entity at its first empty line into header block and body.
fn split_entity(entity: &[u8]) -> (&[u8], &[u8]) {
    match lines(entity).find(|line| line.text.is_empty()) {
        Some(line) => (
            entity.get(..line.start).unwrap_or_default(),
            entity.get(line.next..).unwrap_or_default(),
        ),
        None => (entity, &[]),
    }
}

/// Unfolded headers: lowercased name and value.
struct Headers(Vec<(String, String)>);

impl Headers {
    fn parse(block: &[u8]) -> Self {
        let mut headers: Vec<(String, Vec<u8>)> = Vec::new();
        // A continuation belongs to the header only if the last line was one.
        let mut open = false;
        for line in lines(block) {
            if matches!(line.text.first(), Some(b' ' | b'\t')) {
                if let (true, Some((_, value))) = (open, headers.last_mut()) {
                    value.extend_from_slice(line.text);
                }
                continue;
            }
            let colon = line.text.iter().position(|&b| b == b':');
            open = colon.is_some();
            if let Some(colon) = colon {
                let (name, value) = line.text.split_at(colon);
                headers.push((
                    String::from_utf8_lossy(name)
                        .trim_end()
                        .to_ascii_lowercase(),
                    value.get(1..).unwrap_or_default().to_vec(),
                ));
            }
        }
        Headers(
            headers
                .into_iter()
                .map(|(name, value)| (name, String::from_utf8_lossy(&value).trim().to_string()))
                .collect(),
        )
    }

    /// The value of a header that may appear once at most.
    fn single(&self, name: &str) -> Result<Option<&str>, &'static str> {
        let mut values = self.0.iter().filter(|(n, _)| n == name);
        let first = values.next().map(|(_, value)| value.as_str());
        match values.next() {
            Some(_) => Err("malformed"),
            None => Ok(first),
        }
    }
}

struct ContentType {
    /// Lowercased `type/subtype`.
    media_type: String,
    /// Lowercased name, unquoted value.
    params: Vec<(String, String)>,
}

impl ContentType {
    fn parse(value: &str) -> Self {
        let mut segments = Vec::new();
        let mut segment = String::new();
        let mut quoted = false;
        let mut chars = value.chars();
        while let Some(c) = chars.next() {
            match c {
                '"' => quoted = !quoted,
                '\\' if quoted => segment.extend(chars.next()),
                ';' if !quoted => segments.push(std::mem::take(&mut segment)),
                _ => segment.push(c),
            }
        }
        segments.push(segment);
        let mut segments = segments.into_iter();
        let media_type = segments
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let params = segments
            .filter_map(|s| {
                let (name, value) = s.split_once('=')?;
                Some((name.trim().to_ascii_lowercase(), value.trim().to_string()))
            })
            .collect();
        ContentType { media_type, params }
    }

    fn param(&self, name: &str) -> Option<&str> {
        self.params
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, value)| value.as_str())
    }
}

/// The address of a `From` value naming exactly one mailbox. The angle-bracket
/// address wins; quoted strings and comments are never read as addresses.
fn address_of(value: &str) -> Option<String> {
    let mut outside = String::new(); // display name, or a bare address
    let mut angle: Option<String> = None;
    let mut in_angle = false;
    let mut quoted = false;
    let mut comment = 0usize;
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c == '\\' && (quoted || comment > 0) {
            chars.next();
        } else if quoted {
            quoted = c != '"';
        } else if c == '(' {
            comment += 1;
        } else if comment > 0 {
            comment -= usize::from(c == ')');
        } else if in_angle {
            match c {
                '>' => in_angle = false,
                _ => angle.as_mut()?.push(c),
            }
        } else if c == '"' {
            quoted = true;
        } else if c == '<' {
            // A second address, or one before the brackets, is ambiguous.
            if angle.is_some() || outside.contains('@') {
                return None;
            }
            outside.clear();
            angle = Some(String::new());
            in_angle = true;
        } else {
            outside.push(c);
        }
    }
    if quoted || in_angle || comment > 0 {
        return None;
    }
    let address = match angle {
        Some(address) if outside.trim().is_empty() => address,
        Some(_) => return None,
        None => outside,
    };
    let address = address.trim();
    let (local, domain) = address.split_once('@')?;
    let plain = |s: &str| {
        !s.is_empty()
            && !s.contains(|c: char| c.is_whitespace() || c.is_control() || "@,;:<>".contains(c))
    };
    (plain(local) && plain(domain)).then(|| address.to_string())
}

// ---------------------------------------------------------------------------
// RFC 5322 date
// ---------------------------------------------------------------------------

/// `[day-of-week ,] day month year hh:mm[:ss] zone [(comment)]` → unix seconds.
fn parse_date(value: &str) -> Option<i64> {
    let value = value.split('(').next()?;
    let value = value.split_once(',').map_or(value, |(_, rest)| rest);
    let mut tokens = value.split_ascii_whitespace();
    let day = number(tokens.next()?, 1..=2)?;
    let month = month_number(tokens.next()?)?;
    let year = tokens.next()?;
    let year = match (year.len(), number(year, 2..=4)?) {
        (2, y) if y < 50 => 2000 + y,
        (2 | 3, y) => 1900 + y,
        (_, y) => y,
    };
    let mut time = tokens.next()?.split(':');
    let hour = number(time.next()?, 1..=2)?;
    let minute = number(time.next()?, 2..=2)?;
    let second = match time.next() {
        Some(s) => number(s, 2..=2)?,
        None => 0,
    };
    let offset = zone_offset(tokens.next()?)?;
    let valid = (1..=days_in_month(year, month)).contains(&day)
        && hour < 24
        && minute < 60
        && second <= 60
        && time.next().is_none()
        && tokens.next().is_none();
    valid.then(|| {
        days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset
    })
}

fn number(token: &str, digits: std::ops::RangeInclusive<usize>) -> Option<i64> {
    let ok = digits.contains(&token.len()) && token.bytes().all(|b| b.is_ascii_digit());
    ok.then(|| token.parse().ok()).flatten()
}

fn month_number(token: &str) -> Option<i64> {
    const MONTHS: [&str; 12] = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let index = MONTHS.iter().position(|m| token.eq_ignore_ascii_case(m))?;
    i64::try_from(index + 1).ok()
}

/// Seconds east of UTC.
fn zone_offset(zone: &str) -> Option<i64> {
    let sign = match zone.bytes().next()? {
        b'+' => 1,
        b'-' => -1,
        _ => {
            let hours = match zone.to_ascii_uppercase().as_str() {
                "UT" | "UTC" | "GMT" | "Z" => 0,
                "EDT" => -4,
                "EST" | "CDT" => -5,
                "CST" | "MDT" => -6,
                "MST" | "PDT" => -7,
                "PST" => -8,
                _ => return None,
            };
            return Some(hours * 3600);
        }
    };
    let hhmm = number(zone.get(1..)?, 4..=4)?;
    (hhmm % 100 < 60).then_some(sign * (hhmm / 100 * 3600 + hhmm % 100 * 60))
}

fn days_in_month(year: i64, month: i64) -> i64 {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    match month {
        2 => 28 + i64::from(leap),
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days since 1970-01-01 (proleptic Gregorian).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pec::cms_verify::{verify_detached, CmsOutcome};

    const ENVELOPE: &[u8] = include_bytes!("../../tests/fixtures/pec/envelope.eml");
    const PART: &[u8] = include_bytes!("../../tests/fixtures/pec/envelope-signed-part.eml");

    fn find(haystack: &[u8], needle: &[u8]) -> usize {
        haystack
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("needle")
    }

    fn lf_only(raw: &[u8]) -> Vec<u8> {
        String::from_utf8(raw.to_vec())
            .unwrap()
            .replace("\r\n", "\n")
            .into_bytes()
    }

    /// A two-part multipart/signed message; "c2ln" is base64 for "sig".
    fn signed(content_type: &str, boundary: &str, content: &str) -> Vec<u8> {
        format!(
            "Content-Type: {content_type}\r\n\r\n--{boundary}\r\n{content}\r\n--{boundary}\r\n\
             Content-Type: application/pkcs7-signature\r\nContent-Transfer-Encoding: base64\r\n\r\n\
             c2ln\r\n\r\n--{boundary}--\r\n"
        )
        .into_bytes()
    }

    const SIMPLE: &str =
        "multipart/signed; protocol=\"application/pkcs7-signature\"; boundary=\"b1\"";

    fn content_of(raw: &[u8]) -> Vec<u8> {
        cut_signed(raw).expect("signed").content.into_owned()
    }

    #[test]
    fn extract_signed_content_excludes_crlf_before_delimiter() {
        let parts = cut_signed(ENVELOPE).unwrap();
        let first = b"\r\n--signed-boundary\r\n";
        let start = find(ENVELOPE, first) + first.len();
        let end = start + find(&ENVELOPE[start..], b"\r\n--signed-boundary");
        assert_eq!(parts.content.as_ref(), &ENVELOPE[start..end]);
        assert_eq!(parts.content.as_ref(), PART);
        assert_eq!(parts.content.as_ptr(), ENVELOPE[start..].as_ptr());
        assert!(matches!(parts.content, Cow::Borrowed(_)));
        assert!(!parts.canonicalized);
        assert!(!parts.opaque);
        assert!(matches!(
            verify_detached(&parts.cms_der, &parts.content),
            CmsOutcome::Ok(_)
        ));
    }

    #[test]
    fn bare_lf_message_verifies_after_canonicalisation() {
        let raw = lf_only(ENVELOPE);
        let parts = cut_signed(&raw).unwrap();
        assert!(parts.canonicalized);
        assert!(matches!(parts.content, Cow::Owned(_)));
        assert_eq!(parts.content.as_ref(), PART);
        assert!(matches!(
            verify_detached(&parts.cms_der, &parts.content),
            CmsOutcome::Ok(_)
        ));
    }

    #[test]
    fn quoted_boundary_and_folded_content_type() {
        let raw = signed(
            "multipart/signed;\r\n\tprotocol=\"application/pkcs7-signature\";\r\n\tboundary=\"----=_Part_1\"",
            "----=_Part_1",
            "body",
        );
        assert_eq!(content_of(&raw), b"body");
        assert_eq!(cut_signed(&raw).unwrap().cms_der, b"sig");
    }

    #[test]
    fn real_provider_content_types() {
        let cases = [
            (
                "application/pkcs7-signature",
                "micalg=sha-256;  boundary=\"----=_Part_47988148_694275454.1796219868024\"",
                "----=_Part_47988148_694275454.1796219868024",
            ),
            (
                "application/x-pkcs7-signature",
                "micalg=sha256; boundary=\"----------=_1796219780-22165-13\"",
                "----------=_1796219780-22165-13",
            ),
            (
                "application/x-pkcs7-signature",
                "micalg=\"sha-256\"; boundary=\"----96B0A2A6D5A6F42B8E88F7DAEB89E68A\"",
                "----96B0A2A6D5A6F42B8E88F7DAEB89E68A",
            ),
            (
                "APPLICATION/PKCS7-SIGNATURE",
                "micalg=sha-1; boundary=plain",
                "plain",
            ),
        ];
        for (protocol, rest, boundary) in cases {
            let ct = format!("Multipart/Signed; protocol=\"{protocol}\"; {rest}");
            assert_eq!(content_of(&signed(&ct, boundary, "body")), b"body", "{ct}");
        }
    }

    #[test]
    fn preamble_and_epilogue_ignored() {
        let mut raw = format!(
            "Content-Type: {SIMPLE}\r\n\r\nThis is a preamble\r\n\r\n--b1 \t\r\nbody\r\n\r\n--b1\r\n\r\nc2ln\r\n--b1--  \r\nepilogue\r\n--b2\r\nmore\r\n"
        )
        .into_bytes();
        // The CRLF before the delimiter is the delimiter's, the one before it is content.
        assert_eq!(content_of(&raw), b"body\r\n");
        raw.truncate(find(&raw, b"epilogue"));
        assert_eq!(content_of(&raw), b"body\r\n");
    }

    #[test]
    fn boundary_string_inside_content_not_at_line_start_ignored() {
        let content = "see --b1 here\r\n --b1\r\n--b1x\r\n--b1-- not\r\nend";
        assert_eq!(
            content_of(&signed(SIMPLE, "b1", content)),
            content.as_bytes()
        );
    }

    /// The reader's MIME parser matches `--boundary` anywhere, so a copy outside
    /// the signed part could make it display a part that was never verified.
    fn with_forged_boundary(before: &[u8], insert: &str) -> Vec<u8> {
        let at = find(ENVELOPE, before);
        [&ENVELOPE[..at], insert.as_bytes(), &ENVELOPE[at..]].concat()
    }

    const FORGED: &str = "x--signed-boundary\r\nContent-Type: text/html\r\n\r\n<forged>\r\n";

    #[test]
    fn boundary_in_preamble_is_malformed() {
        let raw = with_forged_boundary(b"This is an S/MIME", FORGED);
        assert_eq!(cut_signed(&raw).unwrap_err(), "malformed");
    }

    #[test]
    fn boundary_in_signature_part_headers_is_malformed() {
        let raw = with_forged_boundary(
            b"Content-Type: application/pkcs7-signature",
            "X-Note: x--signed-boundary\r\n",
        );
        assert_eq!(cut_signed(&raw).unwrap_err(), "malformed");
    }

    #[test]
    fn boundary_in_epilogue_is_malformed() {
        let mut raw = ENVELOPE.to_vec();
        raw.extend_from_slice(FORGED.as_bytes());
        assert_eq!(cut_signed(&raw).unwrap_err(), "malformed");
    }

    #[test]
    fn normal_preamble_still_cuts() {
        find(ENVELOPE, b"\r\n\r\nThis is an S/MIME signed message\r\n");
        assert_eq!(content_of(ENVELOPE), PART);
    }

    #[test]
    fn plain_message_is_not_signed() {
        for raw in [
            &b"Content-Type: text/plain\r\n\r\nhello\r\n"[..],
            b"Subject: no content type\r\n\r\nhello",
            b"Content-Type: multipart/signed; protocol=\"application/pgp-signature\"; boundary=b\r\n\r\n",
            b"Content-Type: application/pkcs7-mime; smime-type=enveloped-data\r\n\r\nc2ln",
            b"",
        ] {
            assert_eq!(cut_signed(raw).unwrap_err(), "not_signed");
        }
    }

    #[test]
    fn broken_multipart_is_malformed() {
        let head = format!("Content-Type: {SIMPLE}\r\n\r\n");
        for body in [
            "",
            "--b1\r\nbody\r\n",
            "--b1\r\nbody\r\n--b1--\r\n",
            "--b1\r\nbody\r\n--b1\r\n\r\nc2ln\r\n",
            "--b1\r\nbody\r\n--b1\r\n\r\nc2ln\r\n--b1\r\nthird\r\n--b1--\r\n",
            "--b1\r\nbody\r\n--b1\r\n\r\n!!!!\r\n--b1--\r\n",
            "--b1\r\nbody\r\n--b1\r\n\r\n\r\n--b1--\r\n",
        ] {
            let raw = format!("{head}{body}");
            assert_eq!(
                cut_signed(raw.as_bytes()).unwrap_err(),
                "malformed",
                "{body:?}"
            );
        }
        for ct in [
            "multipart/signed; protocol=\"application/pkcs7-signature\"",
            "multipart/signed; protocol=\"application/pkcs7-signature\"; boundary=\"\"",
            "multipart/signed; boundary=b1",
            "multipart/signed; protocol=\"application/pkcs7-signature\"; boundary=b1\r\nContent-Type: text/plain",
        ] {
            assert_eq!(cut_signed(&signed(ct, "b1", "x")).unwrap_err(), "malformed", "{ct}");
        }
    }

    #[test]
    fn opaque_pkcs7_mime_detected() {
        for ct in [
            "application/pkcs7-mime; smime-type=signed-data; name=smime.p7m",
            "application/x-pkcs7-mime; smime-type=\"signed-data\"",
        ] {
            let raw = format!(
                "Content-Type: {ct}\r\nContent-Transfer-Encoding: base64\r\n\r\nc2\r\nln\r\n"
            );
            let parts = cut_signed(raw.as_bytes()).unwrap();
            assert!(parts.opaque);
            assert!(!parts.canonicalized);
            assert!(parts.content.is_empty());
            assert_eq!(parts.cms_der, b"sig");
        }
    }

    fn from_of(value: &str) -> Option<String> {
        envelope_headers(format!("From: {value}\r\n\r\n").as_bytes()).from
    }

    #[test]
    fn envelope_headers_reads_a_single_message_id() {
        let id = |raw: &str| envelope_headers(raw.as_bytes()).message_id;
        assert_eq!(
            id("Message-ID:\r\n <a@b.it>\r\n\r\n").as_deref(),
            Some("<a@b.it>")
        );
        assert_eq!(
            id("Message-ID: <a@b.it>\r\nMessage-Id: <c@d.it>\r\n\r\n"),
            None
        );
        assert_eq!(id("Message-ID: \r\n\r\n"), None);
        assert_eq!(id("\r\nMessage-ID: <a@b.it>\r\n"), None);
    }

    #[test]
    fn envelope_headers_reads_from_and_date() {
        let raw = b"FROM: \"Per conto di: x@y.it\" <posta-certificata@pec.example.it>\r\nDate: Mon, 28 Dec 2026 10:14:43 +0100\r\n\r\nFrom: body@example.it\r\n";
        let headers = envelope_headers(raw);
        assert_eq!(
            headers.from.as_deref(),
            Some("posta-certificata@pec.example.it")
        );
        assert_eq!(headers.date, Some(1_798_449_283));
        assert_eq!(envelope_headers(ENVELOPE).date, Some(1_798_534_800));
        assert_eq!(
            envelope_headers(&lf_only(ENVELOPE)).date,
            Some(1_798_534_800)
        );
    }

    #[test]
    fn real_provider_from_forms() {
        for (value, address) in [
            (
                "posta-certificata@pec.aruba.it",
                "posta-certificata@pec.aruba.it",
            ),
            (
                "\"Per conto di: mauro.nalin@ingpec.eu\" <posta-certificata@pec.aruba.it>",
                "posta-certificata@pec.aruba.it",
            ),
            (
                "Namirial S.p.A. <posta-certificata@sicurezzapostale.it>",
                "posta-certificata@sicurezzapostale.it",
            ),
            (
                "Posta Certificata Legalmail\r\n <posta-certificata@legalmail.it>",
                "posta-certificata@legalmail.it",
            ),
            (
                "\"a \\\" <x@evil.it>\" <posta-certificata@legalmail.it>",
                "posta-certificata@legalmail.it",
            ),
            (
                "posta-certificata@legalmail.it (PEC <x@evil.it>)",
                "posta-certificata@legalmail.it",
            ),
        ] {
            assert_eq!(from_of(value).as_deref(), Some(address), "{value}");
        }
    }

    #[test]
    fn ambiguous_from_is_none() {
        for value in [
            "",
            "nobody",
            "a@b.it, c@d.it",
            "a@b.it <c@d.it>",
            "<a@b.it>, <c@d.it>",
            "<a@b.it> c@d.it",
            "<a@b.it",
            "\"unterminated <a@b.it>",
        ] {
            assert_eq!(from_of(value), None, "{value}");
        }
        assert_eq!(
            envelope_headers(b"From: a@b.it\r\nFrom: c@d.it\r\n\r\n").from,
            None
        );
    }

    fn date_of(value: &str) -> Option<i64> {
        envelope_headers(format!("Date: {value}\r\n\r\n").as_bytes()).date
    }

    #[test]
    fn date_forms() {
        for value in [
            "Mon, 28 Dec 2026 10:14:43 +0100",
            "28 Dec 2026 09:14:43 +0000",
            "Mon,28 dec 2026 09:14:43 GMT",
            "Mon, 28 Dec 2026\r\n 04:14:43 -0500 (EST)",
            "28 Dec 26 09:14:43 UT",
        ] {
            assert_eq!(date_of(value), Some(1_798_449_283), "{value}");
        }
        assert_eq!(date_of("1 Jan 1970 00:00 +0000"), Some(0));
        assert_eq!(date_of("29 Feb 2024 12:00:00 +0000"), Some(1_709_208_000));
    }

    #[test]
    fn unparseable_date_is_none() {
        for value in [
            "",
            "yesterday",
            "28 Dec 2026",
            "28 Foo 2026 10:00:00 +0100",
            "32 Dec 2026 10:00:00 +0100",
            "29 Feb 2026 10:00:00 +0100",
            "28 Dec 2026 24:00:00 +0100",
            "28 Dec 2026 10:00:00",
            "28 Dec 2026 10:00:00 +01",
            "28 Dec 2026 10:00:00 XYZ",
            "28 Dec 99999999999999999999 10:00:00 +0100",
            "28 Dec 2026 10:00:00 +0100 extra",
            "é Dec 2026 10:00:00 +é00",
        ] {
            assert_eq!(date_of(value), None, "{value}");
        }
    }

    #[test]
    fn truncated_input_never_panics() {
        for raw in [ENVELOPE.to_vec(), lf_only(ENVELOPE)] {
            for end in 0..=raw.len() {
                let cut = &raw[..end];
                let _ = envelope_headers(cut);
                if let Ok(parts) = cut_signed(cut) {
                    // Only a message cut after the closing delimiter is whole.
                    assert_eq!(parts.content.as_ref(), PART);
                }
                let _ = cut_signed(&raw[end..]);
            }
        }
    }
}
