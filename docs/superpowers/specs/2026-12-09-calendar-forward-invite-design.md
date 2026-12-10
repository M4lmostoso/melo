# Inoltro di una riunione dal calendario — design (breve)

## Intento

Dal dettaglio di una riunione nel Calendario, poter inoltrare l'invito a terzi.
L'inoltro è la mail d'invito originale con il suo `.ics`, che il destinatario
può aggiungere al calendario. Niente Accetta/Rifiuta: vedi §4, Exchange
tratterebbe l'inoltro come un messaggio dell'organizzatore.

## Obiettivi / non-obiettivi

- Pulsante **Inoltra** solo in `EventDetailModal`, visibile solo se Melo trova
  la mail d'invito d'origine. Senza mail il pulsante non compare: Melo non
  genera inviti da zero.
- Non si modifica l'`.ics` dell'organizzatore (niente aggiunta del terzo agli
  ATTENDEE, niente cambio di METHOD). Quando il terzo risponde, la risposta va
  all'organizzatore, come per un inoltro da Outlook.
- Non serve un percorso d'invio nuovo: il messaggio passa per il composer e la
  normale Uscita, con tutte le regole anti-perdita esistenti.

## Approcci considerati

- **A — scelto.** Riuso dell'inoltro esistente: il pulsante apre il composer
  in modalità `forward` sulla mail d'invito (`buildForwardQuote` +
  `forwardSourceMessageId`, gli allegati arrivano da
  `fetchForwardAttachments`). Si corregge il builder MIME perché un `.ics`
  `METHOD:REQUEST` parta come invito. La correzione vale anche per gli inviti
  inoltrati dalla lista mail, che oggi partono "spenti".
- B — finestra dedicata nel calendario con invio diretto: niente testo di
  accompagnamento e un secondo percorso d'invio da tenere coerente. Scartato.
- Riscrivere l'`.ics` alla Outlook (aggiungere il terzo come invitato): tocca
  un documento dell'organizzatore e non è stato chiesto. Scartato.

## Cosa cambia

### 1. Trovare la mail d'origine (scelta mia, da verificare)

Sul DB reale (2026-12-09) solo 1 dei 270 eventi ha `source_message_id`: gli
altri arrivano da Google Calendar (154) o CalDAV (115) e non sono collegati a
nessuna mail. Ci sono però 329 mail con un `.ics`. Basarsi solo su
`source_message_id` farebbe sparire il pulsante quasi sempre.

Ricerca della mail d'origine, alla prima apertura del dettaglio (asincrona,
il pulsante compare quando la ricerca riesce):

1. `source_message_id` dell'evento, se presente.
2. Altrimenti, un'altra riga `calendar_events` con stesso `account_id` +
   `uid` e `source_message_id` non nullo.
3. Altrimenti, candidati economici: mail non cestinate dello stesso account con
   un allegato calendario (`mime_type LIKE '%calendar%' OR '%ics%'` o
   `filename LIKE '%.ics'`) e oggetto che contiene il titolo dell'evento.
   Al massimo ~5 candidati, dal più recente. Per ognuno si scarica l'`.ics`
   (pochi KB, `fetchIcsContent`) e la si accetta solo se l'UID coincide
   con `event.uid`. Senza `uid` non c'è match.

Il match per UID è l'unica prova accettata: titolo e mittente servono solo a
scegliere chi controllare. Se nessun candidato combacia, il pulsante resta
nascosto. Se viene trovato un `.ics` di un CANCEL, non è un invito da inoltrare.

### 2. Il pulsante

In `EventDetailModal`, accanto alle azioni esistenti: icona `Forward`
(lucide), etichetta "Inoltra". Al click chiude il modal e chiama
`openComposer({ mode: "forward", subject: "Fwd: …", quotedHtml:
buildForwardQuote(msg), threadId, inReplyToMessageId, forwardSourceMessageId })`,
lo stesso schema di `handleForward` in `ContextMenuPortal`. Questo schema va
estratto in un helper condiviso invece di essere copiato.

### 3. Allegati dell'inoltro

`fetchForwardAttachments` oggi scarta le parti `is_inline`. Va tenuta anche una
parte calendario inline: nel DB ci sono 2 casi su 329. Se non ha un nome file,
le si dà `invite.ics`.

### 4. Tipo dell'allegato `.ics` (rivisto il 2026-12-09)

La prima versione promuoveva un `.ics` `METHOD:REQUEST` a parte
`text/calendar; method=REQUEST`. **Ritirata**: Exchange (via DavMail) trasforma
qualsiasi iCalendar REQUEST in uscita in una vera richiesta di riunione *a nome
dell'ORGANIZER*. Tre inoltri sono tornati nella Posta in arrivo del mittente
"da" l'organizzatrice e hanno rinominato la riunione "Fwd: …" nel calendario.
Non si sa se Exchange l'abbia consegnata anche agli altri invitati.

Ora `fetchForwardAttachments` allega ogni file calendario come
`application/octet-stream` (nome `.ics` invariato). Il destinatario riceve il
file e lo può aggiungere al calendario, ma senza Accetta/Rifiuta. Il vero
"inoltro riunione" di Outlook è una funzione del server che DavMail non espone.
Le risposte RSVP (`method=REPLY`, inviate da chi risponde) restano invariate.

### 5. Testi

Nuove chiavi `calendar.*` (es. `calendar.forward`) in **entrambi**
`en-US.json` e `it-IT.json`. Aggiornare l'help con `/document-feature`
solo se richiesto.

## Test

- builder: `.ics` REQUEST → parte alternativa `text/calendar; method=REQUEST`
  + allegato; `.ics` REPLY/CANCEL e allegati normali invariati.
- ricerca della mail d'origine: i tre livelli, rifiuto di un UID diverso,
  nessun match senza `uid`.
- `fetchForwardAttachments`: parte calendario inline inclusa, gli altri
  inline sono ancora esclusi.

## Lasciato a chi implementa

Posizione esatta del pulsante nel modal, soglia di candidati (≈5), dove vive
l'helper condiviso per aprire l'inoltro.
