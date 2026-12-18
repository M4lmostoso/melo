# Correttore ortografico nel composer — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sottolineare gli errori di ortografia negli editor di scrittura di Melo, con lingua riconosciuta per paragrafo e menu Melo (max 5 suggerimenti + Ignora + Aggiungi al dizionario) sul tasto destro.

**Architecture:** Un modulo Rust (`spellcheck.rs`) espone NSSpellChecker + NLLanguageRecognizer come comandi Tauri (stub fuori da macOS). Un servizio TS li chiama con cache per paragrafo; un'estensione TipTap `SpellCheck` disegna decorazioni ProseMirror e intercetta il tasto destro aprendo il `ContextMenu` esistente.

**Tech Stack:** Rust + `objc2-app-kit` 0.3 / `objc2-natural-language` 0.3 (macOS), Tauri v2 commands, TipTap 3 / ProseMirror decorations, Zustand, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-18-composer-spellcheck-design.md`

## Global Constraints

- Solo ortografia: niente grammatica, niente correzione automatica.
- Massimo **5** suggerimenti, nell'ordine restituito da NSSpellChecker.
- Offset sempre in **unità UTF-16** tra Rust e JS.
- Le decorazioni non entrano mai nel documento/HTML inviato (solo `Decoration.inline`).
- Mai sottolineare: citazioni (`blockquote`, `.q-quote`, `.gmail_quote`, `.fw-blk`, `.fw-body`), firma (`.melo-signature`), mark `link`, mark/nodi `code`/`codeBlock`, token URL o email, la parola che contiene il cursore.
- Il controllo non sta mai sul percorso della battitura: debounce **400 ms**, invoke asincrono, risultati scartati se il paragrafo è cambiato.
- Setting `spellcheck_enabled`, default **on** (assente = on), in Impostazioni → Scrittura.
- Fuori da macOS: i comandi rispondono `supported: false` e l'estensione non decora nulla.
- Ogni stringa nuova in **entrambi** `public/locale/en-US.json` e `public/locale/it-IT.json`.
- Classic e cards identici: la classe `.melo-misspelled` non usa `cards:`; colore token `danger` (è un errore reale), mai `red-*`.
- Niente commit di iniziativa: alla fine di ogni task si lascia il lavoro nel working tree; si committa solo se l'utente lo chiede.

## Review Focus

1. **Testo con emoji/accenti composti** ("perché 👍 grazie"): gli offset UTF-16 di Rust devono cadere sulle parole giuste in ProseMirror — test in Task 3 (`mapParagraphOffsets` con emoji e `hardBreak`).
2. **Risposta lampo prima che arrivi il risultato** (scrivo, poi in 300 ms cancello la parola): un risultato in ritardo non deve decorare testo diverso — test in Task 4 (`stale result is dropped`).
3. **Incolla di un testo lungo (50 paragrafi)**: un solo invoke, non 50 — test in Task 4 (`batches changed paragraphs in one call`).
4. **Paragrafo di una parola** ("Ok"): niente lingua sbagliata → fallback a precedente/hint/italiano — test in Task 1 (`resolve_language` fallback chain).
5. **Tasto destro su parola corretta o su testo della citazione originale** nel QuoteEditor: nessun menu di correzione — test in Task 5 (`no menu outside a misspelling`) e Task 4 (`quote editor checks only user ranges`).

---

### Task 1: Modulo Rust `spellcheck.rs` e comandi Tauri

**Files:**
- Create: `src-tauri/src/spellcheck.rs`
- Modify: `src-tauri/src/lib.rs` (mod + registrazione comandi nell'`invoke_handler`, accanto agli altri)
- Modify: `src-tauri/Cargo.toml` (sezione `[target.'cfg(target_os = "macos")'.dependencies]`: `objc2-app-kit = { version = "0.3", default-features = false, features = [...] }` con le feature per `NSSpellChecker`; `objc2-natural-language = "0.3"` con `NLLanguageRecognizer`, `NLLanguage`; aggiungere a `objc2-foundation` le feature necessarie: `NSArray`, `NSRange`, `NSDictionary`, `NSValue`)

**Interfaces:**
- Produces (Rust, serde `camelCase`):
  ```rust
  #[derive(Deserialize)] pub struct ParagraphIn { pub id: String, pub text: String, #[serde(default)] pub previous_language: Option<String> }
  #[derive(Serialize)]   pub struct Misspelling { pub start: u32, pub length: u32 } // UTF-16
  #[derive(Serialize)]   pub struct ParagraphOut { pub id: String, pub language: String, pub misspellings: Vec<Misspelling> }
  #[derive(Serialize)]   pub struct CheckResult { pub supported: bool, pub paragraphs: Vec<ParagraphOut> }

  #[tauri::command] async fn spell_check_paragraphs(app: AppHandle, paragraphs: Vec<ParagraphIn>, hint_language: Option<String>, doc_tag: i64) -> Result<CheckResult, String>
  #[tauri::command] async fn spell_suggest(app: AppHandle, word: String, language: String) -> Result<Vec<String>, String> // ≤ 5
  #[tauri::command] async fn spell_detect_language(app: AppHandle, text: String) -> Result<Option<String>, String>
  #[tauri::command] async fn spell_learn(app: AppHandle, word: String) -> Result<(), String>
  #[tauri::command] async fn spell_ignore(app: AppHandle, word: String, doc_tag: i64) -> Result<(), String>
  #[tauri::command] async fn spell_open_document(app: AppHandle) -> Result<i64, String>   // 0 fuori da macOS
  #[tauri::command] async fn spell_close_document(app: AppHandle, doc_tag: i64) -> Result<(), String>

  /// Pura, testabile ovunque.
  pub fn resolve_language(detected: Option<(&str, f64)>, text_len_utf16: usize, previous: Option<&str>, hint: Option<&str>, default: &str) -> String
  ```
- Ogni chiamata AppKit gira sul main thread: `app.run_on_main_thread(move || …)` + `tokio::sync::oneshot` per il risultato; i comandi sono `async` così l'IPC non resta bloccato.

- [ ] **Step 1: Test di `resolve_language`** (in `spellcheck.rs`, `#[cfg(test)]`, nessuna dipendenza AppKit):
  ```rust
  #[test] fn confident_detection_wins() { assert_eq!(resolve_language(Some(("fr", 0.9)), 60, Some("it"), Some("en"), "it"), "fr"); }
  #[test] fn short_text_uses_previous() { assert_eq!(resolve_language(Some(("en", 0.9)), 2, Some("it"), Some("fr"), "it"), "it"); }
  #[test] fn short_first_paragraph_uses_hint() { assert_eq!(resolve_language(Some(("de", 0.4)), 8, None, Some("en"), "it"), "en"); }
  #[test] fn nothing_known_uses_default() { assert_eq!(resolve_language(None, 3, None, None, "it"), "it"); }
  #[test] fn low_confidence_long_text_uses_previous() { assert_eq!(resolve_language(Some(("es", 0.3)), 80, Some("it"), None, "it"), "it"); }
  ```
  Regola: rilevamento accettato se (`len >= 8` e confidenza `>= 0.8`) oppure (`len >= 20` e confidenza `>= 0.5`); altrimenti `previous` (= `previous_language` del paragrafo) → `hint` → `default`.
- [ ] **Step 2:** `cd src-tauri && cargo test spellcheck` → FAIL (funzione assente).
- [ ] **Step 3: Implementa `resolve_language`** e il resto del modulo:
  - lingue candidate = `NSSpellChecker.sharedSpellChecker().availableLanguages()` ridotte al codice base (`en_GB` → `en`), usate come `languageConstraints` di `NLLanguageRecognizer`; `languageHints`: `it` 0.35, `en` 0.35, le altre preferite (`userPreferredLanguages`) 0.1;
  - `default` = primo di `userPreferredLanguages` ridotto a base, altrimenti `"it"`;
  - per ogni paragrafo, in ordine: rileva (`dominantLanguage` + `languageHypothesesWithMaximum(1)`), `resolve_language`, poi scorre gli errori con `checkSpellingOfString:startingAt:language:wrap:false:inSpellDocumentWithTag:wordCount:` fino a `NSNotFound`; il dizionario da passare a NSSpellChecker è la variante disponibile che inizia col codice base (preferendo quella in `userPreferredLanguages`);
  - `spell_suggest`: `guessesForWordRange:inString:language:inSpellDocumentWithTag:` (tag 0), `take(5)`;
  - `spell_open_document` = `uniqueSpellDocumentTag`, `spell_close_document` = `closeSpellDocumentWithTag:`, `spell_learn` = `learnWord:`, `spell_ignore` = `ignoreWord:inSpellDocumentWithTag:`;
  - `#[cfg(not(target_os = "macos"))]`: `supported: false`, liste vuote, tag 0, no-op.
- [ ] **Step 4:** `cargo test spellcheck` → PASS; `cargo build` → nessun warning nuovo.
- [ ] **Step 5: Verifica manuale con `npm run tauri dev`**, dalla console devtools:
  `await window.__TAURI__.core.invoke("spell_check_paragraphs", { paragraphs: [{id:"a",text:"Questo è un tesot di prova"},{id:"b",text:"This is a tset"}], hintLanguage: null, docTag: 0 })`
  Atteso: `a` → `language:"it"`, un errore su `tesot` (start 12, length 5); `b` → `"en"`, errore su `tset`. `spell_suggest {word:"tesot",language:"it"}` → ≤ 5 voci con `testo` tra le prime.

---

### Task 2: Servizio TS `spellcheck` (client + cache)

**Files:**
- Create: `src/services/spellcheck/spellcheckClient.ts`
- Test: `src/services/spellcheck/spellcheckClient.test.ts`

**Interfaces:**
- Consumes: comandi del Task 1 (nomi argomenti in camelCase: `paragraphs`, `hintLanguage`, `docTag`, `word`, `language`, `text`; ogni paragrafo `{ id, text, previousLanguage }`).
- Produces:
  ```ts
  export interface ParagraphInput { id: string; text: string; previousLanguage?: string | null } // lingua del paragrafo precedente nel documento (fallback per i paragrafi corti)
  export interface MisspellingRange { start: number; length: number } // UTF-16
  export interface ParagraphResult { id: string; language: string; misspellings: MisspellingRange[] }
  export function checkParagraphs(paragraphs: ParagraphInput[], opts: { hintLanguage: string | null; docTag: number }): Promise<ParagraphResult[]>
  export function suggest(word: string, language: string): Promise<string[]>
  export function detectLanguage(text: string): Promise<string | null>
  export function learnWord(word: string): Promise<void>
  export function ignoreWord(word: string, docTag: number): Promise<void>
  export function openSpellDocument(): Promise<number>
  export function closeSpellDocument(docTag: number): Promise<void>
  export function isSpellcheckSupported(): boolean // false dopo la prima risposta supported:false
  export function clearSpellCache(): void           // dopo learn/ignore
  ```
- Cache: `Map<string, { language: string; misspellings: MisspellingRange[] }>` chiave `docTag + "\u0000" + (previousLanguage ?? "") + "\u0000" + text`, max 2000 voci (LRU semplice). `checkParagraphs` invia a Rust solo i testi non in cache e ricompone il risultato nell'ordine di input. Paragrafi vuoti/solo spazi non si inviano.

- [ ] **Step 1: Test** (mock di `@tauri-apps/api/core` `invoke`):
  - `sends only uncached paragraphs`: due chiamate con lo stesso testo → `invoke` chiamato una volta, secondo risultato uguale al primo.
  - `skips blank paragraphs`: `[{id:"x",text:"   "}]` → nessun invoke, risultato `[{id:"x",language:"",misspellings:[]}]`.
  - `suggest caps at five`: invoke restituisce 7 voci → `suggest` ne restituisce 5 nello stesso ordine.
  - `unsupported disables further calls`: risposta `{supported:false}` → `isSpellcheckSupported()` è `false` e la chiamata seguente non invoca.
  - `clearSpellCache forces recheck`: dopo `clearSpellCache()` lo stesso testo viene reinviato.
- [ ] **Step 2:** `npx vitest run src/services/spellcheck/spellcheckClient.test.ts` → FAIL.
- [ ] **Step 3:** Implementa le funzioni sopra in `spellcheckClient.ts`.
- [ ] **Step 4:** Stesso comando → PASS.

---

### Task 3: Funzioni pure dell'estensione (estrazione paragrafi, mapping offset, esclusioni)

**Files:**
- Create: `src/components/composer/spellcheck/paragraphs.ts`
- Test: `src/components/composer/spellcheck/paragraphs.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ExtractedParagraph {
    id: string;              // hash del testo + posizione d'inizio del blocco
    text: string;            // testo del textblock; ogni nodo inline non testuale (image, hardBreak) → U+FFFC
    from: number;            // posizione PM d'inizio del contenuto del textblock
    offsetToPos: (utf16Offset: number) => number;
    excluded: Array<[number, number]>; // intervalli UTF-16 da non decorare (link, code, URL, email)
  }
  export function extractParagraphs(doc: PMNode, opts?: { onlyRanges?: Array<[number, number]> }): ExtractedParagraph[]
  export function misspellingsToRanges(p: ExtractedParagraph, ms: MisspellingRange[], cursorPos: number | null): Array<{ from: number; to: number; word: string }>
  ```
- Regole: salta textblock dentro `blockquote`/`codeBlock` e nodi la cui `class` (attributi HTML preservati) contiene un selettore escluso dai Global Constraints; URL = `/\b(?:https?:\/\/|www\.)\S+/`, email = `/\S+@\S+\.\S+/`; un errore che interseca `excluded` o che contiene `cursorPos` viene scartato. Con `onlyRanges` (QuoteEditor) un paragrafo è incluso solo se interseca un intervallo, e un errore solo se interseca un intervallo (dopo l'estensione alla parola intera).

- [ ] **Step 1: Test** (doc costruiti con lo schema di `@tiptap/starter-kit` + Link):
  - `maps offsets past emoji`: paragrafo `"ok 👍 tesot"`, errore `{start:6,length:5}` → range PM che copre esattamente `tesot`.
  - `maps offsets past hardBreak`: `"ciao<br>tesot"` → range corretto su `tesot`.
  - `skips blockquote paragraphs`: doc con un `blockquote` → `extractParagraphs` non lo restituisce.
  - `drops misspelling inside link`, `drops url and email tokens`: `"vedi www.exmaple.com o mario@exmaple.it"` → nessun range.
  - `drops word under cursor`: cursore dentro `tesot` → nessun range; cursore altrove → un range.
  - `onlyRanges limits to user text`: testo originale con errore + intervallo utente con errore → solo l'errore nell'intervallo utente.
- [ ] **Step 2:** `npx vitest run src/components/composer/spellcheck/paragraphs.test.ts` → FAIL.
- [ ] **Step 3:** Implementa.
- [ ] **Step 4:** Stesso comando → PASS.

---

### Task 4: Estensione TipTap `SpellCheck` (decorazioni, debounce, intervalli utente)

**Files:**
- Create: `src/components/composer/spellcheck/SpellCheckExtension.ts`
- Test: `src/components/composer/spellcheck/SpellCheckExtension.test.ts`
- Modify: `src/styles/globals.css`: `.melo-misspelled { text-decoration: underline wavy var(--color-danger); text-decoration-skip-ink: none; text-underline-offset: 2px; }`

**Interfaces:**
- Consumes: Task 2 (`checkParagraphs`, `openSpellDocument`, `closeSpellDocument`, `detectLanguage`, `isSpellcheckSupported`), Task 3 (`extractParagraphs`, `misspellingsToRanges`).
- Produces:
  ```ts
  export interface SpellCheckOptions {
    enabled: () => boolean;                 // letto ad ogni ciclo (setting)
    getHintText?: () => string | null;      // testo del messaggio citato (Composer/InlineReply)
    trackUserRanges?: boolean;              // true solo in QuoteEditor
  }
  export const spellCheckPluginKey: PluginKey<SpellCheckState>;
  export interface SpellCheckState { decorations: DecorationSet; userRanges: Array<[number, number]>; docTag: number; languages: Map<string, string> /* paragraph id → lang */ }
  export const SpellCheck: Extension<SpellCheckOptions>;
  export function misspellingAt(state: EditorState, pos: number): { from: number; to: number; word: string; language: string } | null
  export function replaceMisspelling(editor: Editor, range: { from: number; to: number }, replacement: string): void // una transazione, mark della parola conservati
  export function dropWordDecorations(editor: Editor, word: string): void
  ```
- Comportamento: `onCreate` → `openSpellDocument()`; `onDestroy` → `closeSpellDocument(tag)`. Il hint si calcola una volta (`detectLanguage(getHintText())`, primi 2000 caratteri). A ogni transazione con `docChanged` le decorazioni si mappano (`DecorationSet.map`), quelle che intersecano i range cambiati si rimuovono, e parte un debounce di 400 ms; allo scadere: `extractParagraphs` (con `onlyRanges` se `trackUserRanges`), `checkParagraphs` passando per ciascun paragrafo `previousLanguage` = lingua nota (da `languages`) del textblock precedente nel documento, altrimenti `null`, poi si confronta il testo corrente di ciascun paragrafo con quello inviato e si scartano i non uguali. Con `trackUserRanges`, ogni transazione con meta `uiEvent` `input`/`paste` (o `inputType` da `handleTextInput`/`handlePaste`) aggiunge al set i range inseriti (dalla `StepMap`), e tutti i range si mappano a ogni transazione; il contenuto caricato con `setContent` non vi entra mai.

- [ ] **Step 1: Test** (editor TipTap reale in jsdom, `vi.useFakeTimers()`, client del Task 2 mockato):
  - `decorates after debounce`: digita `"tesot"`, avanza 399 ms → nessuna decorazione; 400 ms → una decorazione `.melo-misspelled` su `tesot` (cursore spostato altrove).
  - `stale result is dropped`: il mock risolve dopo che il testo del paragrafo è cambiato → nessuna decorazione.
  - `batches changed paragraphs in one call`: `setContent` con 50 paragrafi → `checkParagraphs` chiamato una volta con 50 voci.
  - `disabled does nothing`: `enabled: () => false` → `checkParagraphs` mai chiamato.
  - `quote editor checks only user ranges`: `trackUserRanges: true`, contenuto iniziale con `"erore"`, poi l'utente digita `" tesot"` → decorata solo `tesot`.
  - `html output has no decoration markup`: `editor.getHTML()` non contiene `melo-misspelled`.
  - `replaceMisspelling keeps bold`: `<strong>tesot</strong>` → `<strong>testo</strong>`, un solo passo di undo.
- [ ] **Step 2:** `npx vitest run src/components/composer/spellcheck/SpellCheckExtension.test.ts` → FAIL.
- [ ] **Step 3:** Implementa.
- [ ] **Step 4:** Stesso comando → PASS.

---

### Task 5: Menu sul tasto destro

**Files:**
- Create: `src/components/composer/spellcheck/SpellCheckMenu.tsx`
- Create: `src/components/composer/spellcheck/useSpellCheckMenu.ts`
- Test: `src/components/composer/spellcheck/SpellCheckMenu.test.tsx`
- Modify: `public/locale/en-US.json`, `public/locale/it-IT.json` (chiavi sotto `composer.spellcheck.*`)

**Interfaces:**
- Consumes: Task 4 (`misspellingAt`, `replaceMisspelling`, `dropWordDecorations`, `spellCheckPluginKey` per `docTag`), Task 2 (`suggest`, `learnWord`, `ignoreWord`, `clearSpellCache`), `ContextMenu` (`src/components/ui/ContextMenu.tsx`, props `items`, `position`, `onClose`).
- Produces:
  ```ts
  export function useSpellCheckMenu(editor: Editor | null): { menu: React.ReactNode } // da rendere accanto a <EditorContent/>
  export function buildSpellMenuItems(args: { suggestions: string[]; onReplace: (s: string) => void; onIgnore: () => void; onLearn: () => void }): ContextMenuItem[]
  ```
- Il hook aggancia `contextmenu` sul `editor.view.dom`: se `misspellingAt(state, posAtCoords)` è `null` non fa nulla (nessun `preventDefault`); altrimenti `preventDefault` + `stopPropagation`, `suggest(word, language)`, apre `ContextMenu` in un portal (proprio, NON tramite `contextMenuStore`, così funziona anche in `ComposerWindow`/`ThreadWindow` che non montano `ContextMenuPortal`).
- Stringhe (copy fissata):
  | chiave | en-US | it-IT |
  |---|---|---|
  | `composer.spellcheck.noSuggestions` | No suggestions | Nessun suggerimento |
  | `composer.spellcheck.ignore` | Ignore | Ignora |
  | `composer.spellcheck.addToDictionary` | Add to dictionary | Aggiungi al dizionario |

- [ ] **Step 1: Test:**
  - `builds up to five suggestions then actions`: 5 suggerimenti → 5 voci, separatore, `Ignora`, `Aggiungi al dizionario` (ids `s0..s4`, `sep`, `ignore`, `learn`).
  - `no suggestions shows disabled row`: `[]` → prima voce `disabled: true` con `t("composer.spellcheck.noSuggestions")`.
  - `no menu outside a misspelling`: `contextmenu` su una parola non decorata → `defaultPrevented === false`, nessun menu renderizzato.
  - `replace via menu`: clic sulla prima voce → testo sostituito, menu chiuso.
  - `ignore removes all decorations of the word` e chiama `ignoreWord(word, docTag)` + `clearSpellCache()`.
- [ ] **Step 2:** `npx vitest run src/components/composer/spellcheck/SpellCheckMenu.test.tsx` → FAIL.
- [ ] **Step 3:** Implementa; aggiungi le chiavi in entrambi i locale.
- [ ] **Step 4:** Stesso comando → PASS.

---

### Task 6: Setting e cablaggio nei quattro editor

**Files:**
- Modify: `src/stores/uiStore.ts` (`spellcheckEnabled: boolean` default `true`, `setSpellcheckEnabled(v)` che persiste `spellcheck_enabled` = `"true"`/`"false"` con `setSetting`)
- Modify: `src/App.tsx`, `src/ComposerWindow.tsx`, `src/ThreadWindow.tsx` (restore: `getSetting("spellcheck_enabled")`, `"false"` → `false`, altrimenti `true`; accanto al restore di `signature_white_transparent`)
- Modify: `src/components/settings/tabs/ComposingTab.tsx` (un `ToggleRow` nella sezione `behavior`)
- Modify: `src/components/composer/Composer.tsx` (`SpellCheck.configure({ enabled, getHintText: () => testo di quotedHtml })`, `spellcheck: "false"` negli `attributes` per spegnere il nativo, `useSpellCheckMenu(editor).menu`)
- Modify: `src/components/email/InlineReply.tsx` (idem, hint dal testo del messaggio a cui si risponde)
- Modify: `src/components/settings/TemplateEditor.tsx` (senza hint)
- Modify: `src/components/composer/QuoteEditor.tsx` (`trackUserRanges: true`, senza hint)
- Modify: `public/locale/en-US.json`, `public/locale/it-IT.json`
- Test: `src/stores/uiStore.test.ts` (aggiunta)

**Interfaces:**
- Consumes: Task 4 `SpellCheck`, Task 5 `useSpellCheckMenu`.
- `enabled` legge `useUIStore.getState().spellcheckEnabled` (non un valore catturato), così il toggle vale subito.
- Copy:
  | chiave | en-US | it-IT |
  |---|---|---|
  | `settings.composing.spellcheck` | Spell check | Controllo ortografico |
  | `settings.composing.spellcheckDesc` | Underline misspelled words while you write, in the language of each paragraph (macOS) | Sottolinea le parole con errori mentre scrivi, nella lingua di ogni paragrafo (macOS) |

- [ ] **Step 1: Test** in `uiStore.test.ts`: `spellcheckEnabled defaults to true`; `setSpellcheckEnabled(false) persists "false"` (mock di `setSetting`).
- [ ] **Step 2:** `npx vitest run src/stores/uiStore.test.ts` → FAIL.
- [ ] **Step 3:** Implementa store, restore, toggle, cablaggio negli editor e chiavi locale.
- [ ] **Step 4:** `npx vitest run src/stores/uiStore.test.ts` → PASS; `npm run test` → tutta la suite verde (incluso `semanticColors.test.ts` e i test i18n); `npx tsc --noEmit` → nessun errore.
- [ ] **Step 5: Verifica nell'app** (`npm run tauri dev`), in ordine:
  1. Composer nuovo: `Questo è un tesot.` → `tesot` sottolineata dopo ~½ s; tasto destro → max 5 voci con `testo`; clic → sostituita.
  2. Stessa mail, nuovo paragrafo `This is a tset.` → `tset` sottolineata e suggerimento `test`.
  3. Paragrafo `Merci pour le mesage.` → `mesage` sottolineata (francese riconosciuto).
  4. Risposta a una mail inglese, prima riga `Ok` → nessun falso errore.
  5. "Modifica citazione": il testo originale non è mai sottolineato; una parola sbagliata digitata dentro sì.
  6. Tasto destro su una parola corretta → menu attuale (nessun menu Melo).
  7. Toggle off in Impostazioni → Scrittura → sottolineature spariscono al ciclo successivo; on → tornano.
  8. Stile "cards" e tema scuro: sottolineatura identica e visibile.
  9. Inviare a sé stessi: l'HTML ricevuto non contiene `melo-misspelled`.

---

### Task 7: Documentazione della funzione

**Files:**
- Modify: secondo la skill `document-feature` (`src/constants/helpContent.ts`, `docs/`), solo dopo conferma dell'utente (regola: niente modifiche a docs/CLAUDE.md di iniziativa).

- [ ] **Step 1:** Chiedere all'utente se eseguire `/document-feature` per il correttore.
