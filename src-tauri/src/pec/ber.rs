//! BER to DER length normaliser.
//!
//! Several PEC providers sign with BER indefinite lengths, which the `der`
//! crate refuses, so every CMS blob goes through [`to_der`] before parsing.

use std::borrow::Cow;

const MAX_INPUT: usize = 64 * 1024 * 1024;
const MAX_DEPTH: usize = 64;

const CONSTRUCTED: u8 = 0x20;
const OCTET_STRING: u8 = 0x04;

/// Rewrites the indefinite lengths in `input` as definite ones.
///
/// Input without any indefinite length is returned borrowed. Otherwise the
/// result is owned, and every element that holds no indefinite length is still
/// copied byte for byte: certificates and signed attributes are hashed from the
/// output. An OCTET STRING that needs rewriting is also joined into its
/// primitive form, the only one DER allows.
///
/// Errors: `truncated`, `too_deep`, `too_large`, `bad_length`.
pub fn to_der(input: &[u8]) -> Result<Cow<'_, [u8]>, &'static str> {
    if input.len() > MAX_INPUT {
        return Err("too_large");
    }
    // First pass, writing nothing: is there anything to rewrite at all?
    let mut indefinite = false;
    let mut at = 0;
    while at < input.len() {
        let (end, found) = walk(input, at, 1, None)?;
        indefinite |= found;
        at = end;
    }
    if !indefinite {
        return Ok(Cow::Borrowed(input));
    }
    let mut out = Vec::with_capacity(input.len());
    let mut at = 0;
    while at < input.len() {
        at = walk(input, at, 1, Some(&mut out))?.0;
    }
    Ok(Cow::Owned(out))
}

struct Header<'a> {
    tag: &'a [u8],
    /// `None` for the indefinite form.
    length: Option<usize>,
    content_start: usize,
}

impl Header<'_> {
    fn constructed(&self) -> bool {
        self.tag.first().is_some_and(|b| b & CONSTRUCTED != 0)
    }
}

fn byte(input: &[u8], at: usize) -> Result<u8, &'static str> {
    input.get(at).copied().ok_or("truncated")
}

fn header(input: &[u8], start: usize) -> Result<Header<'_>, &'static str> {
    let first = byte(input, start)?;
    let mut at = start + 1;
    if first & 0x1F == 0x1F {
        // High tag number: continues while the top bit is set.
        loop {
            let next = byte(input, at)?;
            at += 1;
            if next & 0x80 == 0 {
                break;
            }
        }
    }
    let tag = input.get(start..at).ok_or("truncated")?;
    let first_length = byte(input, at)?;
    at += 1;
    // Tag 0 is end-of-contents, which `walk` consumes before getting here.
    if first == 0 {
        return Err("bad_length");
    }
    let length = match first_length {
        0x80 => None,
        0xFF => return Err("bad_length"),
        short if short < 0x80 => Some(usize::from(short)),
        long => {
            let mut length = 0usize;
            for _ in 0..(long & 0x7F) {
                length = length
                    .checked_mul(256)
                    .ok_or("bad_length")?
                    .checked_add(usize::from(byte(input, at)?))
                    .ok_or("bad_length")?;
                at += 1;
            }
            Some(length)
        }
    };
    Ok(Header {
        tag,
        length,
        content_start: at,
    })
}

/// Walks the element starting at `start`, appending its DER form to `out` when
/// there is one. Returns where the element ends and whether it holds an
/// indefinite length.
fn walk(
    input: &[u8],
    start: usize,
    depth: usize,
    mut out: Option<&mut Vec<u8>>,
) -> Result<(usize, bool), &'static str> {
    if depth > MAX_DEPTH {
        return Err("too_deep");
    }
    let head = header(input, start)?;
    let out_start = out.as_ref().map_or(0, |o| o.len());
    let mut at = head.content_start;
    let mut indefinite = head.length.is_none();

    let end = match head.length {
        Some(length) => {
            let end = at
                .checked_add(length)
                .filter(|&end| end <= input.len())
                .ok_or("truncated")?;
            if head.constructed() {
                // Children may not run past their parent.
                let bounded = input.get(..end).ok_or("truncated")?;
                while at < end {
                    let (next, found) = walk(bounded, at, depth + 1, out.as_deref_mut())?;
                    indefinite |= found;
                    at = next;
                }
            }
            end
        }
        None => {
            if !head.constructed() {
                return Err("bad_length");
            }
            loop {
                if input
                    .get(at..)
                    .is_some_and(|rest| rest.starts_with(&[0, 0]))
                {
                    break at + 2;
                }
                // A lone trailing zero is half an end-of-contents marker.
                if input.get(at..) == Some(&[0]) {
                    return Err("truncated");
                }
                at = walk(input, at, depth + 1, out.as_deref_mut())?.0;
            }
        }
    };

    let Some(out) = out else {
        return Ok((end, indefinite));
    };
    if !indefinite {
        // Drop what the children wrote and keep the original bytes.
        out.truncate(out_start);
        out.extend_from_slice(input.get(start..end).ok_or("truncated")?);
    } else if head.tag == [OCTET_STRING | CONSTRUCTED] {
        out.truncate(out_start);
        let mut value = Vec::new();
        join_segments(input, start, depth, &mut value)?;
        out.push(OCTET_STRING);
        push_length(out, value.len());
        out.append(&mut value);
    } else {
        let mut prefix = head.tag.to_vec();
        push_length(&mut prefix, out.len() - out_start);
        out.splice(out_start..out_start, prefix);
    }
    Ok((end, indefinite))
}

/// Concatenates the primitive segments of the OCTET STRING at `start`, which
/// `walk` has already checked for length and depth.
fn join_segments(
    input: &[u8],
    start: usize,
    depth: usize,
    value: &mut Vec<u8>,
) -> Result<usize, &'static str> {
    if depth > MAX_DEPTH {
        return Err("too_deep");
    }
    let head = header(input, start)?;
    let mut at = head.content_start;
    let end = head.length.map(|length| at.saturating_add(length));
    if head.tag == [OCTET_STRING] {
        let end = end.ok_or("bad_length")?;
        value.extend_from_slice(input.get(at..end).ok_or("truncated")?);
        return Ok(end);
    }
    if head.tag != [OCTET_STRING | CONSTRUCTED] {
        return Err("bad_length");
    }
    loop {
        match end {
            Some(end) if at >= end => return Ok(end),
            None if input
                .get(at..)
                .is_some_and(|rest| rest.starts_with(&[0, 0])) =>
            {
                return Ok(at + 2)
            }
            _ => at = join_segments(input, at, depth + 1, value)?,
        }
    }
}

/// Appends the minimal DER encoding of `length`.
fn push_length(out: &mut Vec<u8>, length: usize) {
    let bytes = length.to_be_bytes();
    let skip = bytes.iter().take_while(|&&b| b == 0).count();
    let significant = bytes.get(skip..).unwrap_or_default();
    if length >= 0x80 {
        out.push(0x80 | significant.len() as u8);
        out.extend_from_slice(significant);
    } else {
        out.push(length as u8);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cms::content_info::ContentInfo;
    use der::Decode;

    const STREAM_SIGNED: &[u8] = include_bytes!("../../tests/fixtures/pec/stream-signed.der");

    fn owned(input: &[u8]) -> Vec<u8> {
        match to_der(input) {
            Ok(Cow::Owned(out)) => out,
            other => panic!("expected an owned conversion, got {other:?}"),
        }
    }

    /// `depth` nested indefinite SEQUENCEs.
    fn nested(depth: usize) -> Vec<u8> {
        let mut input = [0x30, 0x80].repeat(depth);
        input.extend(vec![0u8; 2 * depth]);
        input
    }

    #[test]
    fn der_input_is_borrowed_unchanged() {
        // The non-minimal length proves nothing is rewritten.
        let input = [0x30, 0x81, 0x05, 0x30, 0x03, 0x02, 0x01, 0x05];
        match to_der(&input) {
            Ok(Cow::Borrowed(out)) => assert_eq!(out, input),
            other => panic!("expected borrowed, got {other:?}"),
        }
    }

    #[test]
    fn indefinite_sequence_becomes_definite() {
        assert_eq!(
            owned(&[0x30, 0x80, 0x02, 0x01, 0x05, 0x00, 0x00]),
            [0x30, 0x03, 0x02, 0x01, 0x05]
        );
    }

    #[test]
    fn nested_indefinite_inside_definite_parent_fixes_parent_length() {
        assert_eq!(
            owned(&[0x30, 0x07, 0x30, 0x80, 0x02, 0x01, 0x05, 0x00, 0x00]),
            [0x30, 0x05, 0x30, 0x03, 0x02, 0x01, 0x05]
        );
    }

    #[test]
    fn long_form_lengths_emitted_minimal() {
        let mut child = vec![0x04, 0x82, 0x01, 0x28];
        child.extend([0xAB; 296]);
        let mut input = vec![0x30, 0x80];
        input.extend(&child);
        input.extend([0x00, 0x00]);

        let out = owned(&input);
        assert_eq!(out[..4], [0x30, 0x82, 0x01, 0x2C]);
        assert_eq!(out[4..], child[..]);

        // 128 is the first length that needs the long form.
        let mut input = vec![0x30, 0x80, 0x04, 0x7E];
        input.extend([0; 126]);
        input.extend([0x00, 0x00]);
        assert_eq!(owned(&input)[..3], [0x30, 0x81, 0x80]);
    }

    #[test]
    fn definite_children_bytes_preserved() {
        // Stands in for a certificate: definite, with a non-minimal length
        // that a re-encoding would change.
        let certificate = [0x30, 0x81, 0x06, 0x30, 0x81, 0x03, 0x02, 0x01, 0x07];
        let mut input = vec![0x31, 0x80];
        input.extend(certificate);
        input.extend([0x00, 0x00]);

        let out = owned(&input);
        assert_eq!(out[..2], [0x31, 0x09]);
        assert_eq!(out[2..], certificate);
    }

    #[test]
    fn high_tag_numbers_are_kept() {
        assert_eq!(
            owned(&[0xBF, 0x81, 0x00, 0x80, 0x02, 0x01, 0x05, 0x00, 0x00]),
            [0xBF, 0x81, 0x00, 0x03, 0x02, 0x01, 0x05]
        );
    }

    #[test]
    fn constructed_octet_string_is_joined() {
        // Segments: primitive, nested indefinite, nested definite.
        let input = [
            0x30, 0x80, 0x24, 0x80, 0x04, 0x01, 0xAA, 0x24, 0x80, 0x04, 0x01, 0xBB, 0x00, 0x00,
            0x24, 0x03, 0x04, 0x01, 0xCC, 0x00, 0x00, 0x00, 0x00,
        ];
        assert_eq!(owned(&input), [0x30, 0x05, 0x04, 0x03, 0xAA, 0xBB, 0xCC]);
    }

    #[test]
    fn non_octet_string_segment_is_bad_length() {
        assert_eq!(
            to_der(&[0x24, 0x80, 0x02, 0x01, 0x05, 0x00, 0x00]),
            Err("bad_length")
        );
    }

    #[test]
    fn truncated_end_of_contents_is_error() {
        for input in [
            &[0x30, 0x80, 0x02, 0x01, 0x05][..],
            &[0x30, 0x80, 0x02, 0x01, 0x05, 0x00],
            &[0x30, 0x80],
            &[0x30],
            &[0x30, 0x82, 0x01],
            &[0x30, 0x05, 0x02, 0x01, 0x05],
            // A child running past its definite parent.
            &[0x30, 0x02, 0x02, 0x01, 0x05],
        ] {
            assert_eq!(to_der(input), Err("truncated"), "{input:02X?}");
        }
    }

    #[test]
    fn malformed_lengths_are_bad_length() {
        for input in [
            // Indefinite length on a primitive.
            &[0x04, 0x80, 0x00, 0x00][..],
            // Reserved length octet.
            &[0x30, 0xFF, 0x00],
            // Length that overflows.
            &[0x30, 0x89, 0x01, 0, 0, 0, 0, 0, 0, 0, 0],
            // End-of-contents with no indefinite element open.
            &[0x00, 0x00],
            &[0x30, 0x02, 0x00, 0x00],
        ] {
            assert_eq!(to_der(input), Err("bad_length"), "{input:02X?}");
        }
    }

    #[test]
    fn depth_65_is_too_deep() {
        assert!(to_der(&nested(64)).is_ok());
        assert_eq!(to_der(&nested(65)), Err("too_deep"));
    }

    #[test]
    fn input_over_64_mib_is_too_large() {
        assert_eq!(to_der(&vec![0; 64 * 1024 * 1024 + 1]), Err("too_large"));
    }

    #[test]
    fn random_bytes_never_panic() {
        // xorshift64, fixed seed. Half of the inputs draw from a small ASN.1
        // alphabet so that the walker gets past the first header.
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        const ALPHABET: [u8; 10] = [0x00, 0x01, 0x02, 0x04, 0x24, 0x30, 0x80, 0x81, 0x1F, 0xFF];
        for i in 0..1000 {
            let len = (next() % 200) as usize;
            let input: Vec<u8> = (0..len)
                .map(|_| {
                    let r = next();
                    if i % 2 == 0 {
                        r as u8
                    } else {
                        ALPHABET[(r % ALPHABET.len() as u64) as usize]
                    }
                })
                .collect();
            let _ = to_der(&input);
        }
    }

    #[test]
    fn openssl_stream_signature_converts_and_parses() {
        assert_eq!(STREAM_SIGNED[..2], [0x30, 0x80], "fixture must be BER");
        assert!(ContentInfo::from_der(STREAM_SIGNED).is_err());

        let out = owned(STREAM_SIGNED);
        let content_info = ContentInfo::from_der(&out).expect("ContentInfo");
        let signed: cms::signed_data::SignedData =
            content_info.content.decode_as().expect("SignedData");
        assert_eq!(signed.signer_infos.0.len(), 1);
        let content = signed
            .encap_content_info
            .econtent
            .expect("embedded content");
        assert_eq!(
            content.value(),
            include_bytes!("../../tests/fixtures/pec/content.txt")
        );
    }
}
