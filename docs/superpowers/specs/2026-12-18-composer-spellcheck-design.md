# Correttore ortografico nel composer — design

Data: 2026-12-18 · Stato: in approvazione

## Intento

Mentre l'utente scrive una mail, le parole con un probabile errore di ortografia vengono
sottolineate secondo la lingua in cui è scritto quel paragrafo. Col tasto destro su una
parola sottolineata compare il menu di Melo con al massimo 5 correzioni, dalla più
probabile, più "Ignora" e "Aggiungi al dizionario". Oggi il composer non ha nessun
controllo ortografico utilizzabile: nella finestra principale il menu nativo è soppresso
(`App.tsx:319-329`) e il controllo continuo del WKWebView è spento.

L'utente scrive in più lingue (italiano, inglese, francese…), anche nella stessa mail
(es. risposta in inglese sopra una citazione in italiano): la lingua va riconosciuta
**per paragrafo**, non per mail.

## Obiettivi

- Sottolineatura ondulata degli errori in: Composer (finestra principale e finestra
  separata), InlineReply, TemplateEditor, QuoteEditor (solo testo scritto dall'utente).
- Lingua per paragrafo, scelta tra le lingue che l'utente ha attive nel correttore di macOS.
- Tasto destro su una parola sottolineata → menu Melo: fino a 5 suggerimenti ordinati per
  probabilità; clic = sostituzione (un solo passo di undo); poi separatore, "Ignora"
  (per la sessione del documento), "Aggiungi al dizionario" (permanente, dizionario utente
  di macOS — vale anche nelle altre app).
- Impostazione `spellcheck_enabled` (default on) in Impostazioni → Scrittura.
- Tutte le stringhe in `en-US.json` e `it-IT.json`.

## Non-obiettivi

- Grammatica e stile (solo ortografia).
- Windows/Linux: il comando restituisce "non disponibile" e l'editor non sottolinea nulla.
  Le build ufficiali sono solo macOS.
- Correzione automatica mentre si scrive.
- Editor delle firme e campi oggetto/destinatari (l'oggetto è un input semplice: fuori
  scope per ora).

## Anti-obiettivi (sarebbe un fallimento anche se "funziona")

- Digitare diventa percettibilmente più lento, anche in una risposta con una citazione
  lunga (MB di HTML): il controllo non deve mai stare sul percorso della battitura.
- Sottolineature su citazioni (`.q-quote`, `blockquote`, `.gmail_quote`, blocchi di inoltro),
  firma (`.melo-signature`), link, indirizzi email, URL, codice: è testo non dell'utente o
  non linguistico.
- Una parola sbagliata sotto il cursore mentre la si sta ancora scrivendo.
- Il menu di Melo che compare su una parola corretta, o che sostituisce il menu senza
  offrire nulla (tasto destro su una parola non sottolineata → nessun menu di correzione;
  resta il comportamento attuale).
- La mail inviata contiene markup del correttore: le sottolineature sono solo decorazioni
  dell'editor, mai nel documento/HTML.

## Approcci considerati

1. **Correttore nativo di macOS così com'è** (controllo continuo del WKWebView + menu di
   sistema). Minimo lavoro, ma il menu non si può limitare a 5 voci, ha molte voci estranee
   e non ha lo stile di Melo. Scartato.
2. **NSSpellChecker via Rust + decorazioni ProseMirror + menu Melo.** Usa i dizionari già
   installati, la lingua per paragrafo, le parole imparate dall'utente; pieno controllo su
   cosa si controlla e sul menu. **Scelto dall'utente.**
3. **Correttore JS con dizionari Hunspell inclusi (nspell).** Dizionario italiano pesante e
   lento da caricare, ignora il dizionario utente di macOS, suggerimenti di qualità
   inferiore. Scartato.

## Design

### Backend (Rust, `src-tauri/src/spellcheck.rs`)

Comandi Tauri (macOS reali, altre piattaforme stub "unsupported"):

- `spell_check_paragraphs(paragraphs: Vec<{ id, text }>) -> Vec<{ id, language, misspellings: Vec<{ start, length }> }>`
  Per ogni paragrafo: riconosce la lingua dominante limitandola alle lingue attive del
  correttore di sistema (testo troppo corto/ambiguo → lingua del paragrafo precedente,
  altrimenti la prima lingua preferita dell'utente), poi elenca gli errori in quella
  lingua. Gli offset sono in **unità UTF-16** (come le stringhe JS e NSString).
- `spell_suggest(word, language) -> Vec<String>` — guesses di NSSpellChecker nell'ordine
  restituito, troncati a 5.
- `spell_learn(word)` — aggiunge al dizionario utente.
- `spell_ignore(word, doc_tag)` — ignora per il documento; `doc_tag` da
  `spell_open_document()` / chiuso con `spell_close_document(tag)` alla chiusura dell'editor.

Dipendenze: `objc2-app-kit` (già nel lock tramite Tauri) con le feature per
`NSSpellChecker`; per il riconoscimento lingua `NLLanguageRecognizer` (crate
`objc2-natural-language`) o l'ortografia di `checkString:…` di NSSpellChecker — scelta del
builder, purché il risultato sia per paragrafo e vincolato alle lingue attive.
Le chiamate AppKit vanno dove sono sicure (main thread se necessario) senza bloccare l'IPC
per tempi percepibili.

### Frontend

- `src/services/spellcheck/` — client dei comandi, cache per paragrafo (chiave: testo del
  paragrafo → risultato), così un paragrafo non modificato non viene ricontrollato.
- Estensione TipTap `SpellCheck` (in `tiptapExtensions.ts` o file proprio) con un plugin
  ProseMirror:
  - dopo una pausa di battitura (~400 ms) controlla solo i paragrafi cambiati (top-level
    textblock), in un unico invoke; scarta risultati arrivati dopo che il testo è cambiato;
  - salta nodi/mark esclusi: citazioni, firma, link, code; scarta match che sono URL o
    email; non decora la parola che contiene il cursore finché il cursore è lì;
  - mappa gli offset UTF-16 del testo del paragrafo alle posizioni ProseMirror (tenendo
    conto di nodi inline non testuali, es. immagini, `hardBreak`);
  - decorazioni inline con classe `.melo-misspelled` (sottolineatura ondulata, colore
    `danger`, in `globals.css`, identica in classic e cards).
- Tasto destro: l'editor intercetta `contextmenu`; se la posizione cade su una decorazione
  `.melo-misspelled`, `preventDefault`, chiede i suggerimenti e apre il `ContextMenu`
  esistente (`components/ui/ContextMenu.tsx`) con le voci. Se non ci sono suggerimenti,
  una voce disabilitata "Nessun suggerimento" + Ignora/Aggiungi. Altrimenti nessun
  cambiamento al comportamento attuale.
- Sostituzione: una transazione che sostituisce l'intervallo mantenendo i mark della
  parola; Ignora/Aggiungi rimuovono subito tutte le decorazioni di quella parola.
- Impostazione `spellcheck_enabled` (settings, default on) letta all'avvio di ogni editor;
  off → estensione inattiva, nessun invoke.

## Decisioni dopo la revisione del builder

- **Struttura reale dell'editor** (correzione al design sopra): nel Composer firma e
  citazione NON sono nodi dell'editor principale ma div separati (`Composer.tsx` ~1257-1300);
  l'editor principale contiene solo il testo dell'utente. Le esclusioni "citazione/firma"
  servono quindi solo dove quei contenuti sono davvero nell'editor (InlineReply se li
  include, QuoteEditor — vedi sotto).
- **Fallback lingua** (scelta mia): paragrafo troppo corto/ambiguo → lingua del paragrafo
  precedente → per il primo paragrafo di una risposta/inoltro, lingua del messaggio citato
  (parametro `hint_language` di `spell_check_paragraphs`, calcolato una volta dal testo del
  messaggio a cui si risponde) → italiano / prima lingua preferita.
- **Lingue candidate** (scelta mia): sul Mac dell'utente `AppleLanguages` = solo `it-IT`, ma
  sono installati asset per it, en, fr, es, pt. Limitarsi a `userPreferredLanguages`
  escluderebbe il francese. Candidate = `NSSpellChecker.availableLanguages` (lingue con
  dizionario), con priorità (language hints) a it e en e alle lingue preferite.
- **Finestre separate** (scelta mia): `ComposerWindow.tsx` e `ThreadWindow.tsx` non montano
  un host per il menu Melo: va aggiunto. Tasto destro su parola non sottolineata → resta il
  menu nativo attuale (nessuna soppressione nuova).
- **QuoteEditor** (decisione dell'utente): controlla **solo il testo che l'utente scrive**
  dentro la citazione, mai il testo originale. Il plugin tiene un insieme di intervalli
  "scritti dall'utente in questa sessione" (inserimenti da input/incolla), mappato a ogni
  transazione; il controllo e le decorazioni si limitano a quegli intervalli (estesi alla
  parola intera). Il testo originale caricato all'apertura non è mai controllato. Non
  serve persistere gli intervalli: riaprendo la bozza il testo già scritto non viene più
  ricontrollato (accettabile).

## Lasciato al builder

Struttura interna dei file, tempo esatto di debounce, meccanismo di riconoscimento lingua
tra le due opzioni sopra, come trasportare `doc_tag` tra editor e plugin, test (unit sul
mapping offset/esclusioni/ordine suggerimenti; il Rust con test solo dove non serve AppKit).
