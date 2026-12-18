//! Composer spell checker: NSSpellChecker for misspellings and guesses,
//! NLLanguageRecognizer for the language of each paragraph.
//!
//! Every offset that crosses the IPC boundary is in UTF-16 code units — the
//! unit of both NSString and JS strings — so the frontend maps them onto
//! ProseMirror positions without re-encoding.
//!
//! Every AppKit call runs on the main thread (`run_on_main_thread` + a oneshot
//! channel) inside an Objective-C `@try`, so an NSException becomes an `Err`
//! instead of aborting the app; the commands are `async`, so the IPC never
//! blocks while waiting. Outside macOS the commands answer `supported: false`
//! / empty / no-op.

// Outside macOS only the stubs at the bottom are compiled in: everything the
// AppKit implementation uses is dead code there, by design.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;

/// A detection is trusted on a short text (≥ 8 UTF-16 units) only when the
/// recognizer is very sure (≥ 0.8)…
const SHORT_DETECT_LEN_UTF16: usize = 8;
const SHORT_DETECT_CONFIDENCE: f64 = 0.8;
/// …and on a longer text (≥ 20 units) from a plain majority (≥ 0.5).
const LONG_DETECT_LEN_UTF16: usize = 20;
const LONG_DETECT_CONFIDENCE: f64 = 0.5;
/// Language used when nothing else is known.
const FALLBACK_LANGUAGE: &str = "it";
/// Maximum number of suggestions returned by `spell_suggest`.
const MAX_SUGGESTIONS: usize = 5;
/// Longest paragraph checked, in UTF-16 units: the check holds the main
/// thread, so a longer one (a huge pasted line) is skipped.
const MAX_PARAGRAPH_LEN_UTF16: usize = 10_000;
/// How long the language setup (available / preferred languages, recognizer
/// constraints and hints) is reused before being read from AppKit again: a
/// dictionary the user adds in System Settings shows up within a minute.
const SETUP_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParagraphIn {
    pub id: String,
    pub text: String,
    /// Language of the paragraph before this one IN THE DOCUMENT (the
    /// frontend sends only changed paragraphs, so the batch order says
    /// nothing about it). Used as the `previous` fallback.
    #[serde(default)]
    pub previous_language: Option<String>,
}

/// A misspelled word; `start` and `length` are UTF-16 code units.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Misspelling {
    pub start: u32,
    pub length: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParagraphOut {
    pub id: String,
    pub language: String,
    /// True when the language did NOT come from this paragraph's own text
    /// (the detection was missing or untrusted, so previous / hint / default
    /// decided): the result then depends on the context the frontend sent.
    pub language_from_fallback: bool,
    pub misspellings: Vec<Misspelling>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub supported: bool,
    pub paragraphs: Vec<ParagraphOut>,
    /// Version of the language setup the check ran with: bumped each time the
    /// setup cache reloads with different lists (a dictionary added or removed
    /// in System Settings). The frontend drops its cached results when it changes.
    pub setup_version: u64,
}

// ---------------------------------------------------------------------------
// Pure helpers (testable on every platform)
// ---------------------------------------------------------------------------

/// The detected language, if it is trustworthy for a text this long:
/// (≥ 8 UTF-16 units AND confidence ≥ 0.8) OR (≥ 20 units AND confidence ≥ 0.5).
fn accept_detection(detected: Option<(&str, f64)>, text_len_utf16: usize) -> Option<&str> {
    match detected {
        Some((lang, confidence)) if !lang.is_empty() => {
            let short_and_sure = text_len_utf16 >= SHORT_DETECT_LEN_UTF16
                && confidence >= SHORT_DETECT_CONFIDENCE;
            let long_enough = text_len_utf16 >= LONG_DETECT_LEN_UTF16
                && confidence >= LONG_DETECT_CONFIDENCE;
            (short_and_sure || long_enough).then_some(lang)
        }
        _ => None,
    }
}

/// Picks the language of a paragraph and tells whether it is a fallback
/// (`true`) or the paragraph's own detection (`false`). The detection wins
/// when trustworthy: (≥ 8 UTF-16 units AND confidence ≥ 0.8) OR (≥ 20 units
/// AND confidence ≥ 0.5). The short-but-sure branch exists so a short English
/// line inside an Italian mail ("This is a tset") is checked as English, not
/// as Italian with every correct word flagged. Otherwise: the previous
/// paragraph's language, then the hint, then `default`.
pub fn resolve_language(
    detected: Option<(&str, f64)>,
    text_len_utf16: usize,
    previous: Option<&str>,
    hint: Option<&str>,
    default: &str,
) -> (String, bool) {
    if let Some(lang) = accept_detection(detected, text_len_utf16) {
        return (lang.to_string(), false);
    }
    let lang = previous
        .filter(|s| !s.is_empty())
        .or(hint.filter(|s| !s.is_empty()))
        .unwrap_or(default);
    (lang.to_string(), true)
}

/// Reduces a locale / BCP-47 tag to its base language code
/// (`en_GB` → `en`, `zh-Hans` → `zh`, `IT` → `it`).
fn base_code(tag: &str) -> String {
    tag.split(['_', '-'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// The language code NLLanguageRecognizer uses for a locale tag: the base
/// code, never the region (`en_GB` → `en`), and never a script — except
/// Chinese, which NLLanguage only knows as `zh-Hans` / `zh-Hant` (a bare `zh`
/// constraint matches nothing). Every other `xx_Script` (`sr_Latn`) → `xx`.
fn language_code(tag: &str) -> String {
    let mut parts = tag.split(['_', '-']);
    let base = parts.next().unwrap_or("").to_ascii_lowercase();
    if base != "zh" {
        return base;
    }
    match parts.next().map(str::to_ascii_lowercase).as_deref() {
        Some("hans") => "zh-Hans".to_string(),
        Some("hant") => "zh-Hant".to_string(),
        _ => base,
    }
}

/// The NSSpellChecker dictionary to use for a language code: the available
/// variant with that exact code (script included), then one with the same
/// base language — each time preferring one the user lists in `preferred`
/// (so an `en_GB` user is not checked against `en_US`).
fn pick_dictionary(lang: &str, available: &[String], preferred: &[String]) -> Option<String> {
    let base = base_code(lang);
    let exact = |d: &String| language_code(d) == lang;
    let same_base = |d: &String| base_code(d) == base;
    preferred
        .iter()
        .find(|d| exact(d) && available.contains(d))
        .or_else(|| available.iter().find(|d| exact(d)))
        .or_else(|| preferred.iter().find(|d| same_base(d) && available.contains(d)))
        .or_else(|| available.iter().find(|d| same_base(d)))
        .cloned()
}

/// Recognizer language codes of `languages` (Chinese script kept), deduplicated,
/// order preserved.
fn language_codes(languages: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for l in languages {
        let c = language_code(l);
        if !c.is_empty() && !out.contains(&c) {
            out.push(c);
        }
    }
    out
}

/// The result for a paragraph too long to check (> `MAX_PARAGRAPH_LEN_UTF16`
/// UTF-16 units): no misspellings, the language from previous / hint /
/// `default`. None when the paragraph is short enough to check.
fn oversized_paragraph(p: &ParagraphIn, hint: Option<&str>, default: &str) -> Option<ParagraphOut> {
    // A UTF-8 length within the limit bounds the UTF-16 length too.
    if p.text.len() <= MAX_PARAGRAPH_LEN_UTF16 {
        return None;
    }
    let len = p.text.encode_utf16().count();
    if len <= MAX_PARAGRAPH_LEN_UTF16 {
        return None;
    }
    let previous = p.previous_language.as_deref().map(language_code).filter(|l| !l.is_empty());
    let (language, language_from_fallback) =
        resolve_language(None, len, previous.as_deref(), hint, default);
    Some(ParagraphOut {
        id: p.id.clone(),
        language,
        language_from_fallback,
        misspellings: Vec::new(),
    })
}

/// Recognizer hints: `it` and `en` 0.35 each, every other preferred
/// language 0.1.
fn language_hints(preferred_codes: &[String]) -> Vec<(String, f64)> {
    let mut hints = vec![("it".to_string(), 0.35), ("en".to_string(), 0.35)];
    for b in preferred_codes {
        if !hints.iter().any(|(l, _)| l == b) {
            hints.push((b.clone(), 0.1));
        }
    }
    hints
}

/// A blank word never reaches AppKit (guesses / learn / ignore on "" or " ").
fn is_blank_word(word: &str) -> bool {
    word.trim().is_empty()
}

/// Language setup shared by every call: plain strings, so it can cross
/// threads, be cached and be read by every per-paragraph main-thread hop.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Setup {
    available: Vec<String>,
    preferred: Vec<String>,
    default_language: String,
    /// Recognizer `languageConstraints`: the languages we have a dictionary for.
    constraints: Vec<String>,
    /// Recognizer `languageHints`.
    hints: Vec<(String, f64)>,
}

impl Setup {
    fn from_lists(available: Vec<String>, preferred: Vec<String>) -> Self {
        let default_language = preferred
            .first()
            .map(|l| language_code(l))
            .filter(|l| !l.is_empty())
            .unwrap_or_else(|| FALLBACK_LANGUAGE.to_string());
        let constraints = language_codes(&available);
        let hints = language_hints(&language_codes(&preferred));
        Setup { available, preferred, default_language, constraints, hints }
    }

    fn dictionary(&self, lang: &str) -> Option<String> {
        pick_dictionary(lang, &self.available, &self.preferred)
    }
}

struct Cached<T> {
    at: Instant,
    value: Arc<T>,
    version: u64,
}

/// One value, reused until `ttl` has passed since it was stored, with a
/// version that goes up only when a reload stores a DIFFERENT value.
struct TtlCache<T> {
    ttl: Duration,
    slot: Mutex<Option<Cached<T>>>,
}

impl<T: PartialEq> TtlCache<T> {
    const fn new(ttl: Duration) -> Self {
        TtlCache { ttl, slot: Mutex::new(None) }
    }

    /// The value and its version, while fresh.
    fn get(&self, now: Instant) -> Option<(Arc<T>, u64)> {
        let slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        match &*slot {
            Some(c) if now.saturating_duration_since(c.at) < self.ttl => Some((c.value.clone(), c.version)),
            _ => None,
        }
    }

    /// Stores a freshly read value: same as before → same version (the TTL
    /// restarts), different (or first) → version + 1.
    fn put(&self, now: Instant, value: T) -> (Arc<T>, u64) {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        let (value, version) = match slot.take() {
            Some(old) if *old.value == value => (old.value, old.version),
            Some(old) => (Arc::new(value), old.version + 1),
            None => (Arc::new(value), 1),
        };
        *slot = Some(Cached { at: now, value: value.clone(), version });
        (value, version)
    }
}

/// Process-wide: every window and every call shares one setup.
static SETUP_CACHE: TtlCache<Setup> = TtlCache::new(SETUP_TTL);

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn spell_check_paragraphs(
    app: AppHandle,
    paragraphs: Vec<ParagraphIn>,
    hint_language: Option<String>,
    doc_tag: i64,
) -> Result<CheckResult, String> {
    imp::check_paragraphs(&app, paragraphs, hint_language, doc_tag).await
}

#[tauri::command]
pub async fn spell_suggest(
    app: AppHandle,
    word: String,
    language: String,
) -> Result<Vec<String>, String> {
    if is_blank_word(&word) {
        return Ok(Vec::new());
    }
    imp::suggest(&app, word, language).await
}

#[tauri::command]
pub async fn spell_detect_language(app: AppHandle, text: String) -> Result<Option<String>, String> {
    imp::detect_language(&app, text).await
}

#[tauri::command]
pub async fn spell_learn(app: AppHandle, word: String) -> Result<(), String> {
    if is_blank_word(&word) {
        return Ok(());
    }
    imp::learn(&app, word).await
}

#[tauri::command]
pub async fn spell_ignore(app: AppHandle, word: String, doc_tag: i64) -> Result<(), String> {
    if is_blank_word(&word) {
        return Ok(());
    }
    imp::ignore(&app, word, doc_tag).await
}

#[tauri::command]
pub async fn spell_open_document(app: AppHandle) -> Result<i64, String> {
    imp::open_document(&app).await
}

#[tauri::command]
pub async fn spell_close_document(app: AppHandle, doc_tag: i64) -> Result<(), String> {
    imp::close_document(&app, doc_tag).await
}

// ---------------------------------------------------------------------------
// macOS implementation
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use objc2::exception::Exception;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2_app_kit::NSSpellChecker;
    use objc2_foundation::{NSArray, NSDictionary, NSNotFound, NSNumber, NSRange, NSString};
    use objc2_natural_language::NLLanguageRecognizer;
    use std::panic::AssertUnwindSafe;

    fn describe_exception(e: Option<Retained<Exception>>) -> String {
        match e {
            Some(e) => format!("spellcheck: AppKit raised {e}"),
            None => "spellcheck: AppKit raised a nil exception".to_string(),
        }
    }

    /// Runs `f` inside an autorelease pool and an Objective-C `@try`: an
    /// NSException thrown by AppKit becomes an `Err` instead of unwinding
    /// into Rust (which would abort the app).
    pub(super) fn guarded<R>(f: impl FnOnce() -> R) -> Result<R, String> {
        autoreleasepool(|_| objc2::exception::catch(AssertUnwindSafe(f)).map_err(describe_exception))
    }

    /// Runs `f` on the main thread (guarded) and hands the result back. A
    /// panic inside `f` also becomes an `Err` instead of tearing down the
    /// app's main thread.
    async fn on_main<R, F>(app: &AppHandle, f: F) -> Result<R, String>
    where
        R: Send + 'static,
        F: FnOnce() -> R + Send + 'static,
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let out = std::panic::catch_unwind(AssertUnwindSafe(|| guarded(f)));
            let _ = tx.send(out);
        })
        .map_err(|e| format!("spellcheck: main thread unavailable: {e}"))?;
        match rx.await {
            Ok(Ok(v)) => v,
            Ok(Err(_)) => Err("spellcheck: AppKit call panicked".to_string()),
            Err(_) => Err("spellcheck: main thread dropped the request".to_string()),
        }
    }

    fn strings(arr: &NSArray<NSString>) -> Vec<String> {
        arr.iter().map(|s| s.to_string()).collect()
    }

    /// Must run on the main thread in the app.
    pub(super) fn read_setup() -> Setup {
        let checker = NSSpellChecker::sharedSpellChecker();
        Setup::from_lists(
            strings(&checker.availableLanguages()),
            strings(&checker.userPreferredLanguages()),
        )
    }

    /// The cached setup and its version, read again from AppKit once it is
    /// older than `SETUP_TTL`.
    async fn setup(app: &AppHandle) -> Result<(Arc<Setup>, u64), String> {
        if let Some(s) = SETUP_CACHE.get(Instant::now()) {
            return Ok(s);
        }
        let fresh = on_main(app, read_setup).await?;
        Ok(SETUP_CACHE.put(Instant::now(), fresh))
    }

    /// A recognizer constrained to the languages we can check, with the
    /// it/en/preferred hints.
    fn recognizer(setup: &Setup) -> Retained<NLLanguageRecognizer> {
        let rec = unsafe { NLLanguageRecognizer::new() };
        let constraints: Vec<Retained<NSString>> =
            setup.constraints.iter().map(|c| NSString::from_str(c)).collect();
        if !constraints.is_empty() {
            unsafe { rec.setLanguageConstraints(&NSArray::from_retained_slice(&constraints)) };
        }
        let keys: Vec<Retained<NSString>> =
            setup.hints.iter().map(|(l, _)| NSString::from_str(l)).collect();
        let vals: Vec<Retained<NSNumber>> =
            setup.hints.iter().map(|(_, w)| NSNumber::new_f64(*w)).collect();
        let key_refs: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
        let val_refs: Vec<&NSNumber> = vals.iter().map(|v| &**v).collect();
        let dict = NSDictionary::from_slices(&key_refs, &val_refs);
        unsafe { rec.setLanguageHints(&dict) };
        rec
    }

    /// Dominant language (recognizer code, script kept) and its probability.
    fn detect(rec: &NLLanguageRecognizer, text: &NSString) -> Option<(String, f64)> {
        unsafe {
            rec.reset();
            rec.processString(text);
            let lang = rec.dominantLanguage()?;
            let hyps = rec.languageHypothesesWithMaximum(1);
            let confidence = hyps.objectForKey(&lang).map(|n| n.doubleValue()).unwrap_or(0.0);
            Some((language_code(&lang.to_string()), confidence))
        }
    }

    fn misspellings(
        checker: &NSSpellChecker,
        text: &NSString,
        dictionary: &NSString,
        tag: isize,
    ) -> Vec<Misspelling> {
        let len = text.length();
        let mut out = Vec::new();
        let mut start: usize = 0;
        while start < len {
            let range: NSRange = unsafe {
                checker.checkSpellingOfString_startingAt_language_wrap_inSpellDocumentWithTag_wordCount(
                    text,
                    start as isize,
                    Some(dictionary),
                    false,
                    tag,
                    std::ptr::null_mut(),
                )
            };
            if range.location == NSNotFound as usize || range.length == 0 || range.location < start {
                break;
            }
            out.push(Misspelling { start: range.location as u32, length: range.length as u32 });
            start = range.location + range.length;
        }
        out
    }

    /// Checks ONE paragraph, synchronously. Must run on the main thread in
    /// the app; `previous` comes from `p.previous_language`, never from the
    /// batch order.
    pub(super) fn check_one_sync(
        setup: &Setup,
        p: ParagraphIn,
        hint: Option<&str>,
        doc_tag: i64,
    ) -> ParagraphOut {
        let checker = NSSpellChecker::sharedSpellChecker();
        let rec = recognizer(setup);
        let text = NSString::from_str(&p.text);
        let detected = if p.text.trim().is_empty() { None } else { detect(&rec, &text) };
        let previous = p.previous_language.as_deref().map(language_code).filter(|l| !l.is_empty());
        let (language, language_from_fallback) = resolve_language(
            detected.as_ref().map(|(l, c)| (l.as_str(), *c)),
            text.length(),
            previous.as_deref(),
            hint,
            &setup.default_language,
        );
        // No dictionary for this language → nothing we can flag.
        let found = match setup.dictionary(&language) {
            Some(dict) => misspellings(&checker, &text, &NSString::from_str(&dict), doc_tag as isize),
            None => Vec::new(),
        };
        ParagraphOut { id: p.id, language, language_from_fallback, misspellings: found }
    }

    pub(super) fn suggest_sync(setup: &Setup, word: &str, language: &str) -> Vec<String> {
        let checker = NSSpellChecker::sharedSpellChecker();
        let text = NSString::from_str(word);
        let range = NSRange { location: 0, length: text.length() };
        let dict = setup.dictionary(&language_code(language)).map(|d| NSString::from_str(&d));
        checker
            .guessesForWordRange_inString_language_inSpellDocumentWithTag(range, &text, dict.as_deref(), 0)
            .map(|g| g.iter().take(MAX_SUGGESTIONS).map(|s| s.to_string()).collect())
            .unwrap_or_default()
    }

    /// One main-thread hop PER PARAGRAPH (the setup is cached), so webview
    /// input events interleave between paragraphs instead of waiting for a
    /// whole pasted batch.
    pub async fn check_paragraphs(
        app: &AppHandle,
        paragraphs: Vec<ParagraphIn>,
        hint_language: Option<String>,
        doc_tag: i64,
    ) -> Result<CheckResult, String> {
        let (setup, setup_version) = setup(app).await?;
        let hint = hint_language.as_deref().map(language_code).filter(|h| !h.is_empty());
        let mut out = Vec::with_capacity(paragraphs.len());
        for p in paragraphs {
            if let Some(skipped) = oversized_paragraph(&p, hint.as_deref(), &setup.default_language) {
                out.push(skipped);
                continue;
            }
            let setup = setup.clone();
            let hint = hint.clone();
            out.push(on_main(app, move || check_one_sync(&setup, p, hint.as_deref(), doc_tag)).await?);
        }
        Ok(CheckResult { supported: true, paragraphs: out, setup_version })
    }

    pub async fn suggest(app: &AppHandle, word: String, language: String) -> Result<Vec<String>, String> {
        let (setup, _) = setup(app).await?;
        on_main(app, move || suggest_sync(&setup, &word, &language)).await
    }

    pub async fn detect_language(app: &AppHandle, text: String) -> Result<Option<String>, String> {
        let (setup, _) = setup(app).await?;
        on_main(app, move || {
            let rec = recognizer(&setup);
            let ns = NSString::from_str(&text);
            let detected = detect(&rec, &ns);
            accept_detection(detected.as_ref().map(|(l, c)| (l.as_str(), *c)), ns.length())
                .map(str::to_string)
        })
        .await
    }

    pub async fn learn(app: &AppHandle, word: String) -> Result<(), String> {
        on_main(app, move || {
            NSSpellChecker::sharedSpellChecker().learnWord(&NSString::from_str(&word));
        })
        .await
    }

    pub async fn ignore(app: &AppHandle, word: String, doc_tag: i64) -> Result<(), String> {
        on_main(app, move || {
            NSSpellChecker::sharedSpellChecker()
                .ignoreWord_inSpellDocumentWithTag(&NSString::from_str(&word), doc_tag as isize);
        })
        .await
    }

    pub async fn open_document(app: &AppHandle) -> Result<i64, String> {
        on_main(app, || NSSpellChecker::uniqueSpellDocumentTag() as i64).await
    }

    pub async fn close_document(app: &AppHandle, doc_tag: i64) -> Result<(), String> {
        on_main(app, move || {
            NSSpellChecker::sharedSpellChecker().closeSpellDocumentWithTag(doc_tag as isize);
        })
        .await
    }
}

// ---------------------------------------------------------------------------
// Other platforms: unsupported, every command is a no-op
// ---------------------------------------------------------------------------

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::*;

    pub async fn check_paragraphs(
        _app: &AppHandle,
        _paragraphs: Vec<ParagraphIn>,
        _hint_language: Option<String>,
        _doc_tag: i64,
    ) -> Result<CheckResult, String> {
        Ok(CheckResult { supported: false, paragraphs: Vec::new(), setup_version: 0 })
    }

    pub async fn suggest(_app: &AppHandle, _word: String, _language: String) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }

    pub async fn detect_language(_app: &AppHandle, _text: String) -> Result<Option<String>, String> {
        Ok(None)
    }

    pub async fn learn(_app: &AppHandle, _word: String) -> Result<(), String> {
        Ok(())
    }

    pub async fn ignore(_app: &AppHandle, _word: String, _doc_tag: i64) -> Result<(), String> {
        Ok(())
    }

    pub async fn open_document(_app: &AppHandle) -> Result<i64, String> {
        Ok(0)
    }

    pub async fn close_document(_app: &AppHandle, _doc_tag: i64) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the language of [`resolve_language`].
    fn lang(
        detected: Option<(&str, f64)>,
        len: usize,
        previous: Option<&str>,
        hint: Option<&str>,
        default: &str,
    ) -> String {
        resolve_language(detected, len, previous, hint, default).0
    }

    #[test] fn confident_detection_wins() { assert_eq!(lang(Some(("fr", 0.9)), 60, Some("it"), Some("en"), "it"), "fr"); }
    #[test] fn short_text_uses_previous() { assert_eq!(lang(Some(("en", 0.9)), 2, Some("it"), Some("fr"), "it"), "it"); }
    #[test] fn short_first_paragraph_uses_hint() { assert_eq!(lang(Some(("de", 0.4)), 8, None, Some("en"), "it"), "en"); }
    #[test] fn nothing_known_uses_default() { assert_eq!(lang(None, 3, None, None, "it"), "it"); }
    #[test] fn low_confidence_long_text_uses_previous() { assert_eq!(lang(Some(("es", 0.3)), 80, Some("it"), None, "it"), "it"); }

    #[test] fn short_confident_detection_wins() { assert_eq!(lang(Some(("en", 0.9)), 14, Some("it"), None, "it"), "en"); }
    #[test] fn short_unconfident_uses_previous() { assert_eq!(lang(Some(("en", 0.6)), 14, Some("it"), None, "it"), "it"); }

    #[test]
    fn detection_thresholds_are_inclusive() {
        assert_eq!(lang(Some(("fr", 0.5)), 20, Some("it"), None, "it"), "fr");
        assert_eq!(lang(Some(("fr", 0.5)), 19, Some("it"), None, "it"), "it");
        assert_eq!(lang(Some(("fr", 0.8)), 8, Some("it"), None, "it"), "fr");
        assert_eq!(lang(Some(("fr", 0.8)), 7, Some("it"), None, "it"), "it");
        assert_eq!(lang(Some(("fr", 0.79)), 19, Some("it"), None, "it"), "it");
    }

    #[test]
    fn fallback_flag_is_set_only_when_detection_is_not_accepted() {
        assert_eq!(
            resolve_language(Some(("fr", 0.9)), 60, Some("it"), None, "it"),
            ("fr".to_string(), false)
        );
        assert_eq!(
            resolve_language(Some(("fr", 0.9)), 3, Some("it"), None, "it"),
            ("it".to_string(), true)
        );
        assert_eq!(resolve_language(None, 30, None, Some("en"), "it"), ("en".to_string(), true));
        assert_eq!(resolve_language(None, 30, None, None, "it"), ("it".to_string(), true));
    }

    #[test]
    fn paragraph_out_serializes_language_from_fallback() {
        let out = ParagraphOut {
            id: "a".into(),
            language: "it".into(),
            language_from_fallback: true,
            misspellings: vec![],
        };
        let v = serde_json::to_value(&out).unwrap();
        assert_eq!(v["languageFromFallback"], serde_json::Value::Bool(true));
    }

    #[test]
    fn oversized_paragraph_is_skipped_with_fallback_language() {
        let para = |text: String, prev: Option<&str>| ParagraphIn {
            id: "p".to_string(),
            text,
            previous_language: prev.map(str::to_string),
        };
        // At the limit: checked normally.
        assert!(oversized_paragraph(&para("a".repeat(MAX_PARAGRAPH_LEN_UTF16), None), None, "it").is_none());
        // Multi-byte chars: 6000 "è" = 12000 UTF-8 bytes but 6000 UTF-16 units.
        assert!(oversized_paragraph(&para("è".repeat(6000), None), None, "it").is_none());
        // Over the limit: no misspellings, previous → hint → default.
        let long = "a".repeat(MAX_PARAGRAPH_LEN_UTF16 + 1);
        let out = oversized_paragraph(&para(long.clone(), Some("en_GB")), Some("fr"), "it").unwrap();
        assert_eq!(out.id, "p");
        assert_eq!(out.language, "en");
        assert!(out.language_from_fallback);
        assert!(out.misspellings.is_empty());
        assert_eq!(oversized_paragraph(&para(long.clone(), None), Some("fr"), "it").unwrap().language, "fr");
        assert_eq!(oversized_paragraph(&para(long, None), None, "it").unwrap().language, "it");
    }

    #[test]
    fn paragraph_in_reads_previous_language() {
        let p: ParagraphIn =
            serde_json::from_str(r#"{"id":"a","text":"Ok","previousLanguage":"en"}"#).unwrap();
        assert_eq!(p.previous_language.as_deref(), Some("en"));
        let p: ParagraphIn = serde_json::from_str(r#"{"id":"a","text":"Ok"}"#).unwrap();
        assert_eq!(p.previous_language, None);
    }

    #[test]
    fn base_code_strips_region_and_script() {
        assert_eq!(base_code("en_GB"), "en");
        assert_eq!(base_code("zh-Hans"), "zh");
        assert_eq!(base_code("IT"), "it");
    }

    #[test]
    fn language_code_keeps_only_chinese_script_drops_region() {
        assert_eq!(language_code("zh_Hans"), "zh-Hans");
        assert_eq!(language_code("zh-Hant"), "zh-Hant");
        assert_eq!(language_code("zh_HANT_TW"), "zh-Hant");
        assert_eq!(language_code("zh_TW"), "zh");
        assert_eq!(language_code("zh_Latn"), "zh");
        // Every other script subtag is dropped.
        assert_eq!(language_code("sr_Latn_RS"), "sr");
        assert_eq!(language_code("sr-Cyrl"), "sr");
        assert_eq!(language_code("uz_Arab"), "uz");
        assert_eq!(language_code("en_GB"), "en");
        assert_eq!(language_code("es_419"), "es");
        assert_eq!(language_code("IT"), "it");
        assert_eq!(language_code(""), "");
    }

    #[test]
    fn language_codes_keep_scripts_for_recognizer_constraints() {
        let available: Vec<String> =
            ["en", "en_GB", "zh_Hans", "zh_Hant", "sr_Latn", "sr", "it"].iter().map(|s| s.to_string()).collect();
        assert_eq!(language_codes(&available), vec!["en", "zh-Hans", "zh-Hant", "sr", "it"]);
    }

    #[test]
    fn pick_dictionary_prefers_user_variant() {
        let available: Vec<String> = ["en", "en_GB", "it", "pt_BR"].iter().map(|s| s.to_string()).collect();
        let preferred: Vec<String> = ["it", "en_GB"].iter().map(|s| s.to_string()).collect();
        assert_eq!(pick_dictionary("en", &available, &preferred).as_deref(), Some("en_GB"));
        assert_eq!(pick_dictionary("pt", &available, &preferred).as_deref(), Some("pt_BR"));
        assert_eq!(pick_dictionary("de", &available, &preferred), None);
    }

    #[test]
    fn pick_dictionary_maps_script_qualified_language_back() {
        let available: Vec<String> = ["zh_Hans", "zh_Hant", "it"].iter().map(|s| s.to_string()).collect();
        assert_eq!(pick_dictionary("zh-Hant", &available, &[]).as_deref(), Some("zh_Hant"));
        assert_eq!(pick_dictionary("zh-Hans", &available, &[]).as_deref(), Some("zh_Hans"));
        // A bare base code (e.g. a hint) still finds a variant.
        assert_eq!(pick_dictionary("zh", &available, &[]).as_deref(), Some("zh_Hans"));
        // A script the dictionaries lack falls back to the same base language.
        let only_base: Vec<String> = vec!["sr".to_string()];
        assert_eq!(pick_dictionary("sr-Latn", &only_base, &[]).as_deref(), Some("sr"));
    }

    #[test]
    fn hints_give_it_en_priority() {
        let hints = language_hints(&language_codes(&["fr_FR".to_string(), "it".to_string()]));
        assert_eq!(hints, vec![("it".to_string(), 0.35), ("en".to_string(), 0.35), ("fr".to_string(), 0.1)]);
    }

    #[test]
    fn setup_from_lists_precomputes_constraints_hints_default() {
        let s = Setup::from_lists(
            vec!["it".into(), "en_GB".into(), "zh_Hant".into()],
            vec!["zh_Hant".into(), "en_GB".into()],
        );
        assert_eq!(s.default_language, "zh-Hant");
        assert_eq!(s.constraints, vec!["it", "en", "zh-Hant"]);
        assert_eq!(
            s.hints,
            vec![("it".to_string(), 0.35), ("en".to_string(), 0.35), ("zh-Hant".to_string(), 0.1)]
        );
        assert_eq!(s.dictionary("zh-Hant").as_deref(), Some("zh_Hant"));
        assert_eq!(Setup::from_lists(vec![], vec![]).default_language, FALLBACK_LANGUAGE);
    }

    #[test]
    fn ttl_cache_reuses_until_expiry() {
        let cache: TtlCache<u32> = TtlCache::new(Duration::from_secs(60));
        let t0 = Instant::now();
        assert!(cache.get(t0).is_none());
        cache.put(t0, 7);
        assert_eq!(cache.get(t0 + Duration::from_secs(59)).map(|(v, n)| (*v, n)), Some((7, 1)));
        assert!(cache.get(t0 + Duration::from_secs(60)).is_none());
        cache.put(t0 + Duration::from_secs(60), 8);
        assert_eq!(cache.get(t0 + Duration::from_secs(61)).map(|(v, n)| (*v, n)), Some((8, 2)));
        assert_eq!(SETUP_TTL, Duration::from_secs(60));
    }

    #[test]
    fn setup_version_changes_only_when_the_lists_change() {
        let cache: TtlCache<Setup> = TtlCache::new(Duration::from_secs(60));
        let t0 = Instant::now();
        let lists = |a: &[&str]| Setup::from_lists(a.iter().map(|s| s.to_string()).collect(), vec!["it".into()]);
        assert_eq!(cache.put(t0, lists(&["it", "en"])).1, 1);
        // Reload after the TTL with the same lists: same version.
        assert_eq!(cache.put(t0 + Duration::from_secs(61), lists(&["it", "en"])).1, 1);
        // A dictionary added in System Settings: new version.
        assert_eq!(cache.put(t0 + Duration::from_secs(122), lists(&["it", "en", "fr"])).1, 2);
        assert_eq!(cache.get(t0 + Duration::from_secs(123)).unwrap().1, 2);
    }

    #[test]
    fn check_result_serializes_setup_version() {
        let r = CheckResult { supported: true, paragraphs: vec![], setup_version: 3 };
        assert_eq!(serde_json::to_value(&r).unwrap()["setupVersion"], serde_json::json!(3));
    }

    #[test]
    fn blank_words_are_rejected() {
        assert!(is_blank_word(""));
        assert!(is_blank_word("  \n\t"));
        assert!(!is_blank_word("ciao"));
    }

    /// An NSException raised by AppKit is caught and reported, not an abort.
    #[cfg(target_os = "macos")]
    #[test]
    fn objc_exception_becomes_err() {
        use objc2_foundation::NSString;
        let err = imp::guarded(|| {
            let s = NSString::from_str("abc");
            // Out of range: -[NSString characterAtIndex:] raises NSRangeException.
            let _c: u16 = unsafe { objc2::msg_send![&*s, characterAtIndex: 10usize] };
        })
        .unwrap_err();
        assert!(err.contains("characterAtIndex") && err.contains("out of bounds"), "{err}");
        assert_eq!(imp::guarded(|| 42).unwrap(), 42);
    }

    /// Real AppKit path, called directly from the test thread (not the main
    /// thread as in the app). Needs the it/en system dictionaries:
    /// `cargo test --lib spellcheck -- --ignored`.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn appkit_smoke() {
        let setup = imp::read_setup();
        let para = |id: &str, text: &str, prev: Option<&str>| ParagraphIn {
            id: id.into(),
            text: text.into(),
            previous_language: prev.map(str::to_string),
        };
        let paragraphs = vec![
            imp::check_one_sync(&setup, para("a", "Questo è un tesot di prova", None), None, 0),
            imp::check_one_sync(&setup, para("b", "This is a tset", Some("it")), None, 0),
            imp::check_one_sync(&setup, para("c", "This is a longer sentence with a tset inside it", Some("en")), None, 0),
            // Too short to detect: falls back to the explicit previous language.
            imp::check_one_sync(&setup, para("d", "Ok", Some("fr")), None, 0),
        ];
        let res = CheckResult { supported: true, paragraphs, setup_version: 1 };
        eprintln!("{res:?}");
        assert_eq!(res.paragraphs[0].language, "it");
        assert!(!res.paragraphs[0].language_from_fallback);
        assert_eq!(res.paragraphs[0].misspellings, vec![Misspelling { start: 12, length: 5 }]);
        // 14 UTF-16 units: accepted only through the short-but-sure branch (≥ 0.8).
        assert_eq!(res.paragraphs[1].language, "en");
        assert_eq!(res.paragraphs[1].misspellings, vec![Misspelling { start: 10, length: 4 }]);
        assert_eq!(res.paragraphs[2].language, "en");
        assert_eq!(res.paragraphs[2].misspellings, vec![Misspelling { start: 33, length: 4 }]);
        assert_eq!(res.paragraphs[3].language, "fr");
        assert!(res.paragraphs[3].language_from_fallback);
        let guesses = imp::suggest_sync(&setup, "tesot", "it");
        eprintln!("{guesses:?}");
        assert!(guesses.len() <= 5);
        assert!(guesses.iter().any(|g| g == "testo"));
    }
}
