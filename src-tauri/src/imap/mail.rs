//! Parsing a mail anyone may have written: `mail-parser` with its three sharp
//! edges removed. Use [`parse`] instead of `MessageParser::parse` everywhere.
//!
//! - An attached message that is empty or cut short becomes a `Message` with no
//!   parts, and every accessor on it (`len()`, `contents()`, `subject()`) indexes
//!   `parts[0]` and panics. Such a part is turned into an empty binary one.
//! - Messages nested in messages are dropped recursively: a ~1 MB mail of
//!   nothing but `Content-Type: message/rfc822` lines overflows the stack, which
//!   aborts the whole app. [`Mail`] takes them apart in a loop instead.
//! - `parse` can panic itself (known case, 0.9.4: a `debug_assert` on malformed
//!   nestings, so debug builds only). One such mail must be an unreadable mail,
//!   not the end of the sync task that fetched it with forty others.

use mail_parser::{Message, MessageParser, PartType};

pub struct Mail<'x>(Message<'x>);

impl<'x> std::ops::Deref for Mail<'x> {
    type Target = Message<'x>;
    fn deref(&self) -> &Message<'x> {
        &self.0
    }
}

impl Drop for Mail<'_> {
    fn drop(&mut self) {
        let mut parts = std::mem::take(&mut self.0.parts);
        while let Some(mut part) = parts.pop() {
            if let PartType::Message(inner) = &mut part.body {
                parts.append(&mut inner.parts);
            }
        }
    }
}

/// None when `raw` cannot be read.
pub fn parse<'x>(parser: &MessageParser, raw: &'x [u8]) -> Option<Mail<'x>> {
    let parsed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| parser.parse(raw)));
    let mut mail = match parsed {
        Ok(message) => Mail(message?),
        Err(_) => {
            log::warn!("mail-parser panicked on a {}-byte message: treated as unreadable", raw.len());
            return None;
        }
    };
    if mail.0.parts.is_empty() {
        return None;
    }
    let mut pending = vec![&mut mail.0.parts];
    while let Some(parts) = pending.pop() {
        for part in parts.iter_mut() {
            if matches!(&part.body, PartType::Message(inner) if inner.parts.is_empty()) {
                part.body = PartType::Binary(Default::default());
            }
            if let PartType::Message(inner) = &mut part.body {
                pending.push(&mut inner.parts);
            }
        }
    }
    Some(mail)
}
