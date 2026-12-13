# Firme: bianco → trasparente — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In tema scuro, con l'opzione attiva, il bianco delle sole immagini di firma diventa trasparente nel composer e nella lettura delle mail.

**Architecture:** Un filtro SVG `feColorMatrix` (alpha = clamp(3 − R − G − B)) applicato via CSS. Un modulo puro `signatureImages.ts` marca le immagini di firma nell'HTML già trasformato (segmenti per messaggio, contenitori dichiarati, posizione finale), un piccolo script nell'iframe conferma la dimensione al `load`. Il composer applica il filtro alla sola anteprima firma.

**Tech Stack:** React 19, Zustand, DOMPurify, Vitest + jsdom, Tailwind v4.

**Spec:** `docs/superpowers/specs/2026-12-13-signature-white-transparent-design.md`

## Global Constraints

- Attivo solo se `signatureWhiteTransparent === true` **e** tema scuro effettivo (`theme === "dark"` o `system` + `prefers-color-scheme: dark`). Altrimenti l'HTML del renderer e del composer deve essere byte-identico a oggi.
- Matrice del filtro esatta: `values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  -1 -1 -1 0 3"`, `color-interpolation-filters="sRGB"`, seguita da `<feComposite in="mask" in2="SourceGraphic" operator="in" />`. Id: `melo-w2a`.
- Soglia "piccola": `naturalWidth <= 400 && naturalHeight <= 200`.
- Setting key: `signature_white_transparent`, valori `"true"`/`"false"`, default off.
- Ogni stringa nuova in **entrambi** `public/locale/en-US.json` e `public/locale/it-IT.json`.
- Nessun commit: l'utente committa da sé (preferenza utente). I passi "Commit" di questo piano sono sostituiti da "verifica `git diff --stat`".
- Il filtro cambia solo la visualizzazione: nessuna modifica a `body_html` salvato; l'unica modifica all'HTML inviato è `class="melo-signature"` sul div firma.

## Review Focus

1. Mail con citazioni annidate: il logo della firma di un messaggio citato (a metà mail) deve essere marcato; uno screenshot grande a metà testo no → test in Task 2.
2. Signature "logo sopra, testo sotto" (logo seguito da poche righe di contatti): deve contare come fine segmento → test in Task 2 (regola: testo che segue l'immagine nel segmento ≤ 300 caratteri).
3. Outlook `id="Signature"` viene rimosso da DOMPurify (`id` non è in `ALLOWED_ATTR`): va tradotto in classe *prima* della sanitizzazione → test in Task 2.
4. Toggle off o tema chiaro: srcdoc identico a oggi → test in Task 3.
5. Immagine già in cache (`complete` prima che lo script giri) o `loading="lazy"`: la verifica dimensione deve funzionare in entrambi i casi → coperto dallo script in Task 3 (controllo immediato se `complete`, altrimenti listener `load`).

---

### Task 1: Setting `signatureWhiteTransparent` + toggle

**Files:**
- Modify: `src/stores/uiStore.ts`, `src/stores/uiStore.test.ts`
- Modify: `src/components/settings/tabs/ComposingTab.tsx`
- Modify: `src/App.tsx` (restore, vicino a `send_and_archive` ~riga 965), `src/ThreadWindow.tsx`, `src/ComposerWindow.tsx`, `src/PreviewWindow.tsx` (restore, vicino a `ui_style`)
- Modify: `public/locale/en-US.json`, `public/locale/it-IT.json`

**Interfaces:**
- Produces: `useUIStore` → `signatureWhiteTransparent: boolean` (default `false`), `setSignatureWhiteTransparent(enabled: boolean): void` (persiste `signature_white_transparent`, pattern di `setSendAndArchive`).

- [ ] **Step 1: Test** in `uiStore.test.ts`: `"setSignatureWhiteTransparent updates state and persists setting"` — default `false`; dopo `setSignatureWhiteTransparent(true)` lo stato è `true` e `setSetting` è chiamato con `("signature_white_transparent", "true")` (mock come gli altri test del file).
- [ ] **Step 2:** `npx vitest run src/stores/uiStore.test.ts` → FAIL.
- [ ] **Step 3:** Implementa nello store; restore nelle 4 finestre (`=== "true"` → `useUIStore.setState({ signatureWhiteTransparent: true })`, in App via setter come gli altri).
- [ ] **Step 4:** In `ComposingTab`, sezione Firme, sotto `<SignatureEditor />`: `ToggleRow` con `settings.composing.signatureWhiteTransparent` / `settings.composing.signatureWhiteTransparentDesc`.
  - en: "Transparent white in signature images" / "In dark mode, the white background of signature logos becomes transparent (display only; sent mail is unchanged)"
  - it: "Bianco trasparente nelle immagini di firma" / "In tema scuro lo sfondo bianco dei loghi nelle firme diventa trasparente (solo visualizzazione, le mail inviate non cambiano)"
- [ ] **Step 5:** `npx vitest run src/stores/uiStore.test.ts` → PASS; `npx tsc --noEmit` → nessun errore.

### Task 2: Modulo `signatureImages.ts` (rilevamento firme)

**Files:**
- Create: `src/utils/signatureImages.ts`, `src/utils/signatureImages.test.ts`

**Interfaces:**
- Produces:
  - `W2A_FILTER_ID = "melo-w2a"`, `W2A_FILTER_SVG: string` (elemento `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><filter id="melo-w2a" …>` con la matrice dei Global Constraints)
  - `SIG_IMG_CLASS = "melo-sig-img"` (firma certa), `SIG_CANDIDATE_CLASS = "melo-sig-cand"` (da confermare per dimensione)
  - `tagDeclaredSignatureIds(rawHtml: string): string` — PRIMA di `sanitizeHtml`: aggiunge la classe `melo-sig-declared` agli elementi con `id` che contiene "signature" (case-insensitive). Fast path: se `!/\bid\s*=\s*["']?[^"'\s>]*signature/i.test(rawHtml)` ritorna l'input invariato; altrimenti `DOMParser`, `classList.add`, ritorna `body.innerHTML`.
  - `markSignatureImages(html: string): string` — DOPO `transformHtml`.
  - `SIG_SIZE_CHECK_JS: string` — script per l'iframe: per ogni `img.melo-sig-cand`, se `complete` controlla subito, altrimenti al `load`: se `naturalWidth <= 400 && naturalHeight <= 200` aggiunge `melo-sig-img`.

Regole di `markSignatureImages` (DOMParser sul body):
- **Segmenti:** il body, più ogni elemento che corrisponde a `.q-quote, .fw-body, blockquote, .gmail_quote` (i contenitori prodotti/riconosciuti da `forwardedMessage.ts`). Il contenuto di un segmento esclude i segmenti annidati.
- **Dichiarata** → `melo-sig-img`: immagine dentro `.gmail_signature, .moz-signature, .melo-signature, .melo-sig-declared`; oppure immagine che nel segmento segue un nodo di testo il cui contenuto, tolti gli spazi, è esattamente `--`.
- **Posizione** → `melo-sig-cand`: immagine non dichiarata per cui il testo visibile che la segue nello stesso segmento (escludendo i segmenti annidati) è ≤ 300 caratteri dopo il trim.
- Se l'HTML non contiene `<img` ritorna l'input invariato (fast path).

- [ ] **Step 1: Test** (`signatureImages.test.ts`), ognuno costruisce HTML e verifica le classi sugli `img` ri-parsati:
  - `"marks image inside .gmail_signature as signature"` → `melo-sig-img`
  - `"marks image after a -- delimiter"` → `melo-sig-img`
  - `"marks trailing image as candidate"`: `<p>lungo testo…(500 char)</p><p>Mario Rossi</p><img src=x>` → `melo-sig-cand`
  - `"logo followed by short contact lines is a candidate"`: `<p>testo 500 char</p><img src=x><p>Mario Rossi<br>Tel 02 123</p>` → `melo-sig-cand`
  - `"image in the middle of long text is untouched"`: img seguita da 500 char → nessuna classe
  - `"signature of a quoted message mid-mail is marked"`: `<p>Risposta</p><p>Luca</p><img id=a><div class="q-quote"><p>testo citato 500 char</p><p>Anna</p><img id=b><blockquote><p>altro 500 char</p></blockquote></div>` → `a` e `b` `melo-sig-cand`; un'img a metà del testo citato (seguita da 500 char) nessuna classe
  - `"tagDeclaredSignatureIds survives sanitizeHtml"`: `sanitizeHtml(tagDeclaredSignatureIds('<div id="Signature"><img src=x></div>'))` poi `markSignatureImages` → `melo-sig-img`
  - `"returns input unchanged when there are no images"` → `===` input
- [ ] **Step 2:** `npx vitest run src/utils/signatureImages.test.ts` → FAIL.
- [ ] **Step 3:** Implementa secondo le regole sopra.
- [ ] **Step 4:** `npx vitest run src/utils/signatureImages.test.ts` → PASS.

### Task 3: Lettura — EmailRenderer

**Files:**
- Modify: `src/components/email/EmailRenderer.tsx`
- Test: `src/components/email/EmailRenderer.test.tsx` (leggerlo prima: pattern per ispezionare `srcdoc`)

**Interfaces:**
- Consumes: Task 1 `signatureWhiteTransparent`; Task 2 tutte le esportazioni.

- [ ] **Step 1: Test:**
  - `"dark + toggle on: srcdoc contains the w2a filter and marks signature images"`: `useUIStore.setState({ theme: "dark", signatureWhiteTransparent: true })`, html con `.gmail_signature img` → srcdoc contiene `id="melo-w2a"`, `melo-sig-img` e la regola CSS `img.melo-sig-img{filter:url(#melo-w2a) invert(1) hue-rotate(180deg)` (spazi a scelta, il test usa regex).
  - `"toggle off or light theme: srcdoc unchanged"`: stesso html, srcdoc identico (`toBe`) tra `signatureWhiteTransparent: false` e una render di base; idem con `theme: "light"` + toggle on.
- [ ] **Step 2:** `npx vitest run src/components/email/EmailRenderer.test.tsx` → FAIL.
- [ ] **Step 3:** Implementa con `const w2a = htmlDark && signatureWhiteTransparent` (htmlDark come già calcolato nel srcdoc; serve anche nei memo, quindi calcolarlo una volta sopra):
  - `sanitizedBody`: se `w2a`, `tagDeclaredSignatureIds` prima di `sanitizeHtml` (aggiungi la dipendenza).
  - `bodyHtml`: se `w2a`, `markSignatureImages(body)` subito dopo `transformHtml`.
  - `srcdoc`: se `w2a`, `W2A_FILTER_SVG` all'inizio del body; CSS `img.melo-sig-img{filter:url(#melo-w2a) invert(1) hue-rotate(180deg)}`; `SIG_SIZE_CHECK_JS` nello script esistente.
- [ ] **Step 4:** Test → PASS; `npx vitest run src/utils/forwardedMessage.test.ts` → PASS (nessuna regressione).

### Task 4: Composer — anteprima firma e marcatore nell'HTML inviato

**Files:**
- Modify: `src/components/composer/Composer.tsx` (`getFullHtml` ~riga 541, anteprima ~riga 1240)
- Modify: `src/styles/globals.css`
- Test: nuovo `src/components/composer/signatureMarker.test.ts` se `getFullHtml` non è testabile da solo — in quel caso estrai `wrapSignature(signatureHtml: string): string` in `src/utils/signatureImages.ts` e testa lì.

**Interfaces:**
- Consumes: Task 1, `W2A_FILTER_SVG` / `W2A_FILTER_ID` da Task 2.
- Produces: `wrapSignature(signatureHtml: string): string` → `<div class="melo-signature" style="margin-top:16px">${sanitizeHtml(signatureHtml)}</div>`.

- [ ] **Step 1: Test** `"wrapSignature adds the melo-signature class and keeps the margin"` → output contiene `class="melo-signature"` e `margin-top:16px`, e `markSignatureImages(wrapSignature('<img src=x>'))` marca l'img `melo-sig-img`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementa `wrapSignature` e usalo in `getFullHtml`. Nell'anteprima firma: quando tema scuro effettivo **e** `signatureWhiteTransparent`, aggiungi la classe `melo-w2a` al div e renderizza una volta `W2A_FILTER_SVG` (via `dangerouslySetInnerHTML` su uno span nascosto). In `globals.css`: `.melo-w2a img { filter: url(#melo-w2a); }`.
- [ ] **Step 4:** Run → PASS; `npm run test` → tutto verde; `npx tsc --noEmit` → pulito.

### Task 5: Verifica nell'app

- [ ] **Step 1:** `npm run tauri dev`, tema scuro, toggle on. Controlla: una mail con firma Gmail con logo, una risposta con logo nella parte citata, una mail con screenshot grande a metà testo (non deve cambiare), il composer con una firma con logo. Toggle off → tutto come prima. Tema chiaro → tutto come prima.
- [ ] **Step 2:** `git diff --stat` e riepilogo all'utente (nessun commit).
