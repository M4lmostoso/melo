//! Composer spell checker: NSSpellChecker for misspellings and guesses,
//! NLLanguageRecognizer for the language of each paragraph.
//!
//! Every offset that crosses the IPC boundary is in UTF-16 code units — the
//! unit of both NSString and JS strings — so the frontend maps them onto
//! ProseMirror positions without re-encoding.
//!
//! Every AppKit call runs on the main thread (`run_on_main_thread` + a oneshot
//! channel); the commands are `async`, so the IPC never blocks while waiting.
//! Outside macOS the commands answer `supported: false` / empty / no-op.

use serde::{Deserialize, Serialize};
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
    pub misspellings: Vec<Misspelling>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub supported: bool,
    pub paragraphs: Vec<ParagraphOut>,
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

/// Picks the language of a paragraph. The detection wins when trustworthy:
/// (≥ 8 UTF-16 units AND confidence ≥ 0.8) OR (≥ 20 units AND confidence
/// ≥ 0.5). The short-but-sure branch exists so a short English line inside an
/// Italian mail ("This is a tset") is checked as English, not as Italian with
/// every correct word flagged. Otherwise: the previous paragraph's language,
/// then the hint, then `default`.
pub fn resolve_language(
    detected: Option<(&str, f64)>,
    text_len_utf16: usize,
    previous: Option<&str>,
    hint: Option<&str>,
    default: &str,
) -> String {
    accept_detection(detected, text_len_utf16)
        .or(previous.filter(|s| !s.is_empty()))
        .or(hint.filter(|s| !s.is_empty()))
        .unwrap_or(default)
        .to_string()
}

/// Reduces a locale / BCP-47 tag to its base language code
/// (`en_GB` → `en`, `zh-Hans` → `zh`, `IT` → `it`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn base_code(tag: &str) -> String {
    tag.split(['_', '-'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// The NSSpellChecker dictionary to use for a base language: the available
/// variant starting with that code, preferring one the user lists in
/// `preferred` (so an `en_GB` user is not checked against `en_US`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn pick_dictionary(base: &str, available: &[String], preferred: &[String]) -> Option<String> {
    let matches = |d: &String| base_code(d) == base;
    preferred
        .iter()
        .find(|d| matches(d) && available.contains(d))
        .or_else(|| available.iter().find(|d| matches(d)))
        .cloned()
}

/// Base codes of `languages`, deduplicated, order preserved.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn base_codes(languages: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for l in languages {
        let b = base_code(l);
        if !b.is_empty() && !out.contains(&b) {
            out.push(b);
        }
    }
    out
}

/// The result for a paragraph too long to check (> `MAX_PARAGRAPH_LEN_UTF16`
/// UTF-16 units): no misspellings, the language from previous / hint /
/// `default`. None when the paragraph is short enough to check.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn oversized_paragraph(p: &ParagraphIn, hint: Option<&str>, default: &str) -> Option<ParagraphOut> {
    // A UTF-8 length within the limit bounds the UTF-16 length too.
    if p.text.len() <= MAX_PARAGRAPH_LEN_UTF16 {
        return None;
    }
    let len = p.text.encode_utf16().count();
    if len <= MAX_PARAGRAPH_LEN_UTF16 {
        return None;
    }
    let previous = p.previous_language.as_deref().map(base_code).filter(|l| !l.is_empty());
    Some(ParagraphOut {
        id: p.id.clone(),
        language: resolve_language(None, len, previous.as_deref(), hint, default),
        misspellings: Vec::new(),
    })
}

/// Recognizer hints: `it` and `en` 0.35 each, every other preferred
/// language 0.1.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn language_hints(preferred_bases: &[String]) -> Vec<(String, f64)> {
    let mut hints = vec![("it".to_string(), 0.35), ("en".to_string(), 0.35)];
    for b in preferred_bases {
        if !hints.iter().any(|(l, _)| l == b) {
            hints.push((b.clone(), 0.1));
        }
    }
    hints
}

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
    imp::suggest(&app, word, language).await
}

#[tauri::command]
pub async fn spell_detect_language(app: AppHandle, text: String) -> Result<Option<String>, String> {
    imp::detect_language(&app, text).await
}

#[tauri::command]
pub async fn spell_learn(app: AppHandle, word: String) -> Result<(), String> {
    imp::learn(&app, word).await
}

#[tauri::command]
pub async fn spell_ignore(app: AppHandle, word: String, doc_tag: i64) -> Result<(), String> {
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
    use objc2::rc::{autoreleasepool, Retained};
    use objc2_app_kit::NSSpellChecker;
    use objc2_foundation::{NSArray, NSDictionary, NSNotFound, NSNumber, NSRange, NSString};
    use objc2_natural_language::NLLanguageRecognizer;

    /// Runs `f` on the main thread inside an autorelease pool and hands the
    /// result back. A panic inside `f` becomes an `Err` instead of tearing
    /// down the app's main thread.
    async fn on_main<R, F>(app: &AppHandle, f: F) -> Result<R, String>
    where
        R: Send + 'static,
        F: FnOnce() -> R + Send + 'static,
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                autoreleasepool(|_| f())
            }));
            let _ = tx.send(out);
        })
        .map_err(|e| format!("spellcheck: main thread unavailable: {e}"))?;
        match rx.await {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(_)) => Err("spellcheck: AppKit call panicked".to_string()),
            Err(_) => Err("spellcheck: main thread dropped the request".to_string()),
        }
    }

    fn strings(arr: &NSArray<NSString>) -> Vec<String> {
        arr.iter().map(|s| s.to_string()).collect()
    }

    /// Per-call language setup: plain strings, so it can cross threads and be
    /// read once, then shared by every per-paragraph main-thread hop.
    #[derive(Clone)]
    pub(super) struct Setup {
        available: Vec<String>,
        preferred: Vec<String>,
        default_language: String,
    }

    impl Setup {
        /// Must run on the main thread in the app.
        pub(super) fn read() -> Self {
            let checker = NSSpellChecker::sharedSpellChecker();
            let available = strings(&checker.availableLanguages());
            let preferred = strings(&checker.userPreferredLanguages());
            let default_language = preferred
                .first()
                .map(|l| base_code(l))
                .filter(|l| !l.is_empty())
                .unwrap_or_else(|| FALLBACK_LANGUAGE.to_string());
            Setup { available, preferred, default_language }
        }
    }

    /// Spell-checker context: the shared checker plus the language setup.
    struct Context<'a> {
        checker: Retained<NSSpellChecker>,
        setup: std::borrow::Cow<'a, Setup>,
    }

    impl<'a> Context<'a> {
        fn new() -> Context<'static> {
            Context {
                checker: NSSpellChecker::sharedSpellChecker(),
                setup: std::borrow::Cow::Owned(Setup::read()),
            }
        }

        fn with_setup(setup: &'a Setup) -> Self {
            Context {
                checker: NSSpellChecker::sharedSpellChecker(),
                setup: std::borrow::Cow::Borrowed(setup),
            }
        }

        fn dictionary(&self, base: &str) -> Option<String> {
            pick_dictionary(base, &self.setup.available, &self.setup.preferred)
        }

        /// A recognizer constrained to the languages we can check, with the
        /// it/en/preferred hints.
        fn recognizer(&self) -> Retained<NLLanguageRecognizer> {
            let rec = unsafe { NLLanguageRecognizer::new() };
            let constraints: Vec<Retained<NSString>> = base_codes(&self.setup.available)
                .iter()
                .map(|c| NSString::from_str(c))
                .collect();
            if !constraints.is_empty() {
                unsafe { rec.setLanguageConstraints(&NSArray::from_retained_slice(&constraints)) };
            }
            let hints = language_hints(&base_codes(&self.setup.preferred));
            let keys: Vec<Retained<NSString>> =
                hints.iter().map(|(l, _)| NSString::from_str(l)).collect();
            let vals: Vec<Retained<NSNumber>> =
                hints.iter().map(|(_, w)| NSNumber::new_f64(*w)).collect();
            let key_refs: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
            let val_refs: Vec<&NSNumber> = vals.iter().map(|v| &**v).collect();
            let dict = NSDictionary::from_slices(&key_refs, &val_refs);
            unsafe { rec.setLanguageHints(&dict) };
            rec
        }
    }

    /// Dominant language (base code) and its probability.
    fn detect(rec: &NLLanguageRecognizer, text: &NSString) -> Option<(String, f64)> {
        unsafe {
            rec.reset();
            rec.processString(text);
            let lang = rec.dominantLanguage()?;
            let hyps = rec.languageHypothesesWithMaximum(1);
            let confidence = hyps.objectForKey(&lang).map(|n| n.doubleValue()).unwrap_or(0.0);
            Some((base_code(&lang.to_string()), confidence))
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
        let ctx = Context::with_setup(setup);
        let rec = ctx.recognizer();
        let text = NSString::from_str(&p.text);
        let detected = if p.text.trim().is_empty() { None } else { detect(&rec, &text) };
        let previous = p.previous_language.as_deref().map(base_code).filter(|l| !l.is_empty());
        let language = resolve_language(
            detected.as_ref().map(|(l, c)| (l.as_str(), *c)),
            text.length(),
            previous.as_deref(),
            hint,
            &setup.default_language,
        );
        // No dictionary for this language → nothing we can flag.
        let found = match ctx.dictionary(&language) {
            Some(dict) => {
                misspellings(&ctx.checker, &text, &NSString::from_str(&dict), doc_tag as isize)
            }
            None => Vec::new(),
        };
        ParagraphOut { id: p.id, language, misspellings: found }
    }

    pub(super) fn suggest_sync(word: &str, language: &str) -> Vec<String> {
        let ctx = Context::new();
        let text = NSString::from_str(word);
        let range = NSRange { location: 0, length: text.length() };
        let dict = ctx.dictionary(&base_code(language)).map(|d| NSString::from_str(&d));
        ctx.checker
            .guessesForWordRange_inString_language_inSpellDocumentWithTag(range, &text, dict.as_deref(), 0)
            .map(|g| g.iter().take(MAX_SUGGESTIONS).map(|s| s.to_string()).collect())
            .unwrap_or_default()
    }

    /// One main-thread hop for the setup, then one hop PER PARAGRAPH, so
    /// webview input events interleave between paragraphs instead of waiting
    /// for a whole pasted batch.
    pub async fn check_paragraphs(
        app: &AppHandle,
        paragraphs: Vec<ParagraphIn>,
        hint_language: Option<String>,
        doc_tag: i64,
    ) -> Result<CheckResult, String> {
        let setup = std::sync::Arc::new(on_main(app, Setup::read).await?);
        let hint = hint_language.as_deref().map(base_code).filter(|h| !h.is_empty());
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
        Ok(CheckResult { supported: true, paragraphs: out })
    }

    pub async fn suggest(app: &AppHandle, word: String, language: String) -> Result<Vec<String>, String> {
        on_main(app, move || suggest_sync(&word, &language)).await
    }

    pub async fn detect_language(app: &AppHandle, text: String) -> Result<Option<String>, String> {
        on_main(app, move || {
            let ctx = Context::new();
            let rec = ctx.recognizer();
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
        Ok(CheckResult { supported: false, paragraphs: Vec::new() })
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

    #[test] fn confident_detection_wins() { assert_eq!(resolve_language(Some(("fr", 0.9)), 60, Some("it"), Some("en"), "it"), "fr"); }
    #[test] fn short_text_uses_previous() { assert_eq!(resolve_language(Some(("en", 0.9)), 2, Some("it"), Some("fr"), "it"), "it"); }
    #[test] fn short_first_paragraph_uses_hint() { assert_eq!(resolve_language(Some(("de", 0.4)), 8, None, Some("en"), "it"), "en"); }
    #[test] fn nothing_known_uses_default() { assert_eq!(resolve_language(None, 3, None, None, "it"), "it"); }
    #[test] fn low_confidence_long_text_uses_previous() { assert_eq!(resolve_language(Some(("es", 0.3)), 80, Some("it"), None, "it"), "it"); }

    #[test] fn short_confident_detection_wins() { assert_eq!(resolve_language(Some(("en", 0.9)), 14, Some("it"), None, "it"), "en"); }
    #[test] fn short_unconfident_uses_previous() { assert_eq!(resolve_language(Some(("en", 0.6)), 14, Some("it"), None, "it"), "it"); }

    #[test]
    fn detection_thresholds_are_inclusive() {
        assert_eq!(resolve_language(Some(("fr", 0.5)), 20, Some("it"), None, "it"), "fr");
        assert_eq!(resolve_language(Some(("fr", 0.5)), 19, Some("it"), None, "it"), "it");
        assert_eq!(resolve_language(Some(("fr", 0.8)), 8, Some("it"), None, "it"), "fr");
        assert_eq!(resolve_language(Some(("fr", 0.8)), 7, Some("it"), None, "it"), "it");
        assert_eq!(resolve_language(Some(("fr", 0.79)), 19, Some("it"), None, "it"), "it");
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
    fn pick_dictionary_prefers_user_variant() {
        let available: Vec<String> = ["en", "en_GB", "it", "pt_BR"].iter().map(|s| s.to_string()).collect();
        let preferred: Vec<String> = ["it", "en_GB"].iter().map(|s| s.to_string()).collect();
        assert_eq!(pick_dictionary("en", &available, &preferred).as_deref(), Some("en_GB"));
        assert_eq!(pick_dictionary("pt", &available, &preferred).as_deref(), Some("pt_BR"));
        assert_eq!(pick_dictionary("de", &available, &preferred), None);
    }

    #[test]
    fn hints_give_it_en_priority() {
        let hints = language_hints(&base_codes(&["fr_FR".to_string(), "it".to_string()]));
        assert_eq!(hints, vec![("it".to_string(), 0.35), ("en".to_string(), 0.35), ("fr".to_string(), 0.1)]);
    }

    /// Real AppKit path, called directly from the test thread (not the main
    /// thread as in the app). Needs the it/en system dictionaries:
    /// `cargo test --lib spellcheck -- --ignored`.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn appkit_smoke() {
        let setup = imp::Setup::read();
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
        let res = CheckResult { supported: true, paragraphs };
        eprintln!("{res:?}");
        assert_eq!(res.paragraphs[0].language, "it");
        assert_eq!(res.paragraphs[0].misspellings, vec![Misspelling { start: 12, length: 5 }]);
        // 14 UTF-16 units: accepted only through the short-but-sure branch (≥ 0.8).
        assert_eq!(res.paragraphs[1].language, "en");
        assert_eq!(res.paragraphs[1].misspellings, vec![Misspelling { start: 10, length: 4 }]);
        assert_eq!(res.paragraphs[2].language, "en");
        assert_eq!(res.paragraphs[2].misspellings, vec![Misspelling { start: 33, length: 4 }]);
        assert_eq!(res.paragraphs[3].language, "fr");
        let guesses = imp::suggest_sync("tesot", "it");
        eprintln!("{guesses:?}");
        assert!(guesses.len() <= 5);
        assert!(guesses.iter().any(|g| g == "testo"));
    }
}
