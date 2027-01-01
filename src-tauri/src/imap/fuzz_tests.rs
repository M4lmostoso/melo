//! Mutation fuzzing of everything that reads bytes a sender or a server chose.
//!
//! Runs with the normal tests: deterministic (fixed seed), no nightly, no extra
//! crate. A failure prints the input's number and bytes. For a longer hunt:
//!
//! ```text
//! MELO_FUZZ_ITERS=300000 cargo test --release --lib fuzz_tests
//! MELO_FUZZ_SEED=7 …            # another sequence
//! ```
//!
//! What is checked: no panic (arithmetic overflow included, debug builds), and
//! no input that takes seconds — a hang on one message stalls a folder's sync.

use super::*;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::time::Instant;

const SLOW: Duration = Duration::from_secs(3);

fn env(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

struct Rng(u64);

impl Rng {
    fn new(salt: u64) -> Self {
        Self((0x9E37_79B9_7F4A_7C15 ^ salt).wrapping_add(env("MELO_FUZZ_SEED", 0).wrapping_mul(0x2545_F491)) | 1)
    }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
}

/// A few random edits of one seed: what real corruption and hostile input share.
fn mutate(rng: &mut Rng, seeds: &[&[u8]], tokens: &[&[u8]]) -> Vec<u8> {
    let mut data = seeds[rng.below(seeds.len())].to_vec();
    for _ in 0..1 + rng.below(6) {
        let at = rng.below(data.len() + 1);
        let end = (at + rng.below(40)).min(data.len());
        match rng.below(7) {
            0 if at < data.len() => data[at] = rng.next() as u8,
            1 => drop(data.drain(at..end)),
            2 => {
                let piece = data[at..end].to_vec();
                data.splice(at..at, piece);
            }
            3 | 4 => {
                let token = tokens[rng.below(tokens.len())];
                data.splice(at..at, token.iter().copied());
            }
            5 => data.truncate(at),
            _ => {
                let other = seeds[rng.below(seeds.len())];
                let from = rng.below(other.len());
                data.truncate(at);
                data.extend_from_slice(&other[from..]);
            }
        }
    }
    data
}

fn hunt(name: &str, iters: u64, seeds: &[&[u8]], tokens: &[&[u8]], target: impl Fn(&[u8])) {
    let mut rng = Rng::new(name.len() as u64 * 7919);
    let mut inputs: Vec<Vec<u8>> = seeds.iter().map(|s| s.to_vec()).collect();
    let mut i = 0;
    while i < iters.max(inputs.len() as u64) {
        let input = if inputs.is_empty() { mutate(&mut rng, seeds, tokens) } else { inputs.remove(0) };
        let started = Instant::now();
        let outcome = catch_unwind(AssertUnwindSafe(|| target(&input)));
        let text = || String::from_utf8_lossy(&input).into_owned();
        assert!(outcome.is_ok(), "{name}: input {i} panicked:\n{:?}", text());
        assert!(started.elapsed() < SLOW, "{name}: input {i} took {:?}:\n{:?}", started.elapsed(), text());
        i += 1;
    }
}

const MAIL_SEEDS: &[&[u8]] = &[
    b"Received: from a by mx.x.it; Fri, 1 Jan 2027 10:00:00 +0000\r\nAuthentication-Results: mx.x.it;\r\n\tdkim=pass (ok) header.d=x.it; dmarc=pass\r\nFrom: =?utf-8?B?TWFyaW8gUsOyc3Np?= <mario@x.it>\r\nTo: \"Doe, J\" <j@x.it>, g: a@b.it, c@d.it;\r\nCc: undisclosed-recipients:;\r\nSubject: =?iso-8859-1?Q?Perch=E9_no?= =?utf-8?Q?_s=C3=AC?=\r\nDate: Fri, 1 Jan 2027 10:00:00 +0100\r\nMessage-ID: <a@x.it>\r\nReferences: <1@x> <2@x>\r\nList-Unsubscribe: <https://x.it/u?a=1,2>,\r\n <mailto:u@x.it>\r\n\r\nciao\r\n",
    b"From: a@b.it\r\nSubject: m\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: multipart/related; boundary=b2\r\n\r\n--b2\r\nContent-Type: text/html; charset=windows-1252\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>caff=E8 <img src=3D\"cid:l@x\"></p>=\r\n\r\n--b2\r\nContent-Type: image/png; name*0=\"lo\"; name*1=\"go.png\"\r\nContent-ID: <l@x>\r\nContent-Disposition: inline; filename*=utf-8''l%C3%B2go.png\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n--b2--\r\n--b1\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename=\"../../in.eml\"\r\n\r\nFrom: c@d.it\r\nSubject: dentro\r\n\r\ntesto\r\n--b1--\r\n",
    b"From: posta-certificata@pec.x.it\r\nContent-Type: multipart/signed; protocol=\"application/x-pkcs7-signature\"; micalg=sha-256; boundary=\"s\"\r\n\r\n--s\r\nContent-Type: text/plain\r\n\r\nbusta\r\n--s\r\nContent-Type: application/x-pkcs7-signature; name=smime.p7s\r\nContent-Transfer-Encoding: base64\r\n\r\nMIAGCSqGSIb3DQEHAqCAMIACAQExDzANBglghkgBZQMEAgEFADCABgkqhkiG9w0BBwEAAA==\r\n--s--\r\n",
    b"From: x@y.it\nContent-Type: text/calendar; method=REQUEST; charset=utf-8\nContent-Transfer-Encoding: 8bit\n\nBEGIN:VCALENDAR\nMETHOD:REQUEST\nEND:VCALENDAR\n",
    b"",
];

const MAIL_TOKENS: &[&[u8]] = &[
    b"\r\n", b"\n", b"\r", b"\0", b"\xff\xfe", b"\xc3", b"--b1\r\n", b"--b2--", b"\r\n\r\n", b";", b"\"", b"<", b">", b"(", b"((((",
    b"=?utf-8?B?", b"=?utf-8?Q?=", b"?=", b"boundary=", b"charset=utf-7", b"charset=\"\"", b"filename*=utf-8''%", b"filename*99999999999=x",
    b"Content-Type: multipart/mixed; boundary=b1\r\n", b"Content-Type: message/rfc822\r\n\r\n", b"Content-Transfer-Encoding: base64\r\n",
    b"Authentication-Results: ", b"Received: by ", b"Date: Mon, 99 Foo 999999999999 99:99:99 +9999\r\n", "è€😀".as_bytes(),
];

#[test]
fn mail_from_anyone_never_breaks_the_parsers() {
    let trust = AuthTrust::from_config(&ImapConfig {
        host: "imap.x.it".into(),
        port: 993,
        security: "tls".into(),
        username: "me@x.it".into(),
        password: String::new(),
        auth_method: "password".into(),
        accept_invalid_certs: false,
        account_email: None,
    });
    let dir = std::env::temp_dir().join(format!("melo-fuzz-{}", std::process::id()));
    let parser = MessageParser::default();
    hunt("mail", env("MELO_FUZZ_ITERS", 4000), MAIL_SEEDS, MAIL_TOKENS, |raw| {
        let _ = parse_message(&parser, raw, 1, "INBOX", raw.len() as u32, false, false, false, None, &trust);
        let _ = parse_list_header_block(raw);
        // The preview writes its parts to disk: whatever the names say, inside `dir`.
        if let Ok(preview) = parse_eml_preview(raw, &dir) {
            for part in &preview.parts {
                let path = std::path::Path::new(&part.path);
                assert!(path.parent() == Some(dir.as_path()), "part written outside: {path:?}");
            }
        }
        let _ = crate::pec::command::verdict_for(raw, None, 1_800_000_000);
    });
    let _ = std::fs::remove_dir_all(&dir);
}

/// Nesting is the one thing mutation won't reach, and a stack overflow cannot
/// be caught: it takes the whole app down. Test threads have the same 2 MB
/// stack as tokio's workers.
#[test]
fn deeply_nested_mail_does_not_overflow_the_stack() {
    let trust = AuthTrust::default();
    let parser = MessageParser::default();
    let mut multiparts = String::from("From: a@b.it\r\n");
    for i in 0..20_000 {
        multiparts.push_str(&format!("Content-Type: multipart/mixed; boundary=b{i}\r\n\r\n--b{i}\r\n"));
    }
    let messages = "Content-Type: message/rfc822\r\n\r\n".repeat(20_000);
    for raw in [multiparts, messages] {
        let started = Instant::now();
        let _ = parse_message(&parser, raw.as_bytes(), 1, "INBOX", 0, false, false, false, None, &trust);
        assert!(started.elapsed() < SLOW, "took {:?}", started.elapsed());
    }
}

const LINE_SEEDS: &[&[u8]] = &[
    b"* 1 FETCH (UID 42 FLAGS (\\Seen \\Flagged) INTERNALDATE \"16-Feb-2026 12:00:00 +0000\" BODY[] {12}\r\n",
    b"* 12 EXISTS\r\n",
    b"* OK [UIDVALIDITY 12345] UIDs valid\r\n",
    b"16-Feb-2026 12:00:00 +0100",
    b"a3 OK UID FETCH done\r\n",
];

const LINE_TOKENS: &[&[u8]] = &[
    b"{", b"}", b"{18446744073709551615}", b"{-1}", b"[", b"]", b"(", b")", b"\"", b"UID ", b"UID 99999999999999", b"FLAGS (",
    b"INTERNALDATE \"", b"[UIDVALIDITY ", b"* ", b" EXISTS", b"-Feb-", b"9223372036854775807", b"99999999", b":", b" +", b"-", "€".as_bytes(), "é1".as_bytes(), b"\0",
];

#[test]
fn a_servers_answer_lines_never_break_the_parsers() {
    hunt("lines", env("MELO_FUZZ_ITERS", 40_000), LINE_SEEDS, LINE_TOKENS, |raw| {
        let line = String::from_utf8_lossy(raw);
        let _ = parse_untagged_number(&line, "EXISTS");
        let _ = extract_bracket_number(&line, "UIDVALIDITY");
        let _ = extract_fetch_uid(&line);
        let _ = extract_flags_from_fetch(&line);
        let _ = extract_internal_date(&line);
        let _ = extract_literal_size(&line);
        let _ = parse_imap_date(&line);
    });
}

/// The whole response reader, over a real socket: it must end (error or not)
/// once the server hangs up, whatever it said.
#[tokio::test]
async fn a_servers_fetch_answer_never_breaks_the_reader() {
    let seeds: &[&[u8]] = &[
        b"* 1 FETCH (UID 42 FLAGS (\\Seen) BODY[] {5}\r\nhello)\r\na3 OK done\r\n",
        b"* 1 FETCH (FLAGS () BODY[] {5}\r\nhello)\r\n* 2 FETCH (UID 2 BODY[] {0}\r\n)\r\na3 OK done\r\n",
    ];
    let mut rng = Rng::new(4242);
    // Capped: each round uses up a local port, and macOS has 16k of them.
    for i in 0..env("MELO_FUZZ_ITERS", 300).min(1000) {
        let input = mutate(&mut rng, seeds, LINE_TOKENS);
        let shown = String::from_utf8_lossy(&input).into_owned();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.write_all(&input).await;
        });
        let client = tokio::spawn(async move {
            let socket = TcpStream::connect(addr).await.unwrap();
            let mut reader = BufReader::new(ImapStream::Plain(socket));
            let _ = raw_parse_fetch_responses(&mut reader, "a3", Duration::from_secs(2)).await;
        });
        let ended = tokio::time::timeout(SLOW, client).await;
        assert!(matches!(ended, Ok(Ok(()))), "answer {i} broke the reader: {ended:?}\n{shown:?}");
        let _ = server.await;
    }
}
