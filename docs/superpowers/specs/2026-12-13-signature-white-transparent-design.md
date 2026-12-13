# Firme: bianco → trasparente (tema scuro) — design breve

## Intento
In tema scuro i loghi delle firme con sfondo bianco appaiono come rettangoli bianchi, sia nel
composer sia nella lettura (l'EmailRenderer inverte l'HTML e ri-inverte le immagini, quindi lo
sfondo bianco del logo resta bianco). Un'opzione rende trasparente il bianco delle sole immagini
di firma.

## Obiettivi / non-obiettivi
- Obiettivo: toggle in Impostazioni → Composizione → Firme; attivo → in tema scuro il bianco delle
  immagini di firma diventa trasparente, nel composer e nella lettura.
- Non-obiettivo: modificare la mail inviata o salvata. È solo visualizzazione.
- Non-obiettivo: tema chiaro (lì nulla cambia).
- Anti-obiettivo: toccare foto, screenshot incollati o immagini che non sono firme; gli allegati
  (lista allegati) non sono mai coinvolti.

## Approcci considerati
- **A. Filtro SVG `feColorMatrix` via CSS — scelto.** Nessuna elaborazione di file, funziona anche
  sulle immagini remote, si combina con l'inversione esistente. Contro: i colori chiari del logo e
  il bianco *interno* al logo diventano parzialmente/del tutto trasparenti. Verificato con uno
  spike in Safari/WebKit: l'utente ha scelto la resa "lettura scura + filtro" con k = 1, c = 0.
- B. Canvas color-to-alpha: più pulito ai bordi, ma non funziona sulle immagini remote (canvas
  tainted) e costa tempo + cache. Scartato.
- C. Ibrido A+B: due meccanismi da mantenere per un guadagno che lo spike non ha mostrato necessario.
  Scartato.

## Filtro (deciso)
```
<filter id="melo-w2a" color-interpolation-filters="sRGB">
  <feColorMatrix type="matrix" result="mask"
    values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  -1 -1 -1 0 3" />   <!-- alpha = clamp(3 − R − G − B) -->
  <feComposite in="mask" in2="SourceGraphic" operator="in" />    <!-- conserva l'alpha originale -->
</filter>
```
- Lettura scura: `filter: url(#melo-w2a) invert(1) hue-rotate(180deg)` (prima il filtro, poi la
  ri-inversione già esistente). Il `<svg>` del filtro va dentro il documento dell'iframe.
- Composer scuro: `filter: url(#melo-w2a)` sulle immagini della firma (nessuna inversione).

## Quali immagini sono "di firma" (deciso)
La mail viene divisa in **segmenti**: il testo del mittente, poi ogni messaggio citato/inoltrato
(annidati compresi), usando i confini di citazione che Melo già riconosce (`isQuoteStart` e i
contenitori generati da `forwardedMessage.ts`). In ogni segmento un'immagine è di firma se:
1. sta in un contenitore di firma dichiarato (`.gmail_signature`, `.moz-signature`,
   `[id*=signature]` di Outlook, `.melo-signature`), qualunque dimensione; **oppure**
2. segue una riga `--` o l'inizio firma di Outlook desktop (`<a name="_MailAutoSig">`), oppure
   è seguita da ≤ 300 caratteri di testo nel suo segmento (così vale anche "logo sopra, contatti
   sotto"), oppure ha entro 300 caratteri dei recapiti (telefono con etichetta o prefisso
   internazionale, email, `www.`), **ed** è piccola: ≤ 600×300 px, misurati sulla dimensione dichiarata
   (`width`/`height` o stile in px) se presente, altrimenti su quella naturale.

Rivisto dopo la revisione del codice: `--` era "qualunque dimensione" e faceva diventare
trasparenti anche gli screenshot dopo la firma; i loghi retina (2–3× ridotti con `width=`)
non passavano il controllo sulla dimensione naturale. Rivisto dopo la prova nell'app: le firme
aziendali finiscono con indirizzo e disclaimer legale di migliaia di caratteri, quindi la regola
"in fondo" non bastava (regola dei recapiti); i loghi delle firme salvate misurano 451×90 e
600×300 senza dimensione dichiarata (soglia da 400×200 a 600×300).

Le firme inserite da Melo ricevono la classe `melo-signature` sul `div` contenitore (Composer
`signatureDiv`), così sono sempre riconosciute. Unico cambiamento all'HTML inviato.

## Impostazione
Nuova chiave in `settings` (es. `signature_white_transparent`), default **off**, toggle sotto
l'editor firme in `ComposingTab`. Testi in `en-US.json` e `it-IT.json`. Deve arrivare anche alle
finestre thread/composer separate, anche già aperte (evento Tauri `melo-signature-w2a-changed`).

## Lasciato al builder
- Come leggere la dimensione naturale (attributi `width/height` se presenti, altrimenti marcatura
  candidata nel transform + verifica `naturalWidth/Height` al `load` nello script dell'iframe).
- Dove esattamente segmentare (nel `transformHtml` o in un passo dedicato dopo di esso).
- Test: segmentazione con firme a metà mail (citazioni), contenitori dichiarati, immagini grandi
  in fondo escluse, screenshot a metà testo esclusi, tema chiaro invariato, toggle off invariato.
