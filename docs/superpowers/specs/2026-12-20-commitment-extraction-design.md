# Estrazione automatica di impegni e promesse — design

Data: 2026-12-20 · Stato: in approvazione

## Intento

Nelle mail di lavoro si prendono e si ricevono impegni con una data ("te lo mando entro domani", "aspetto l'offerta per il 15", "mi mandi il preventivo entro giovedì?") che poi si perdono. Melo deve riconoscerli da solo nelle **sole mail nuove**, inviate e ricevute, e trasformarli in attività collegate al thread, senza priorità: l'utente poi le sistema. L'affidabilità conta più della copertura: un'attività inventata o duplicata è rumore che fa smettere di fidarsi della lista; un impegno perso in silenzio è il fallimento peggiore.

## Definizioni (decise dall'utente)

- **In uscita = devo fare io**: le mie promesse + le richieste che altri fanno a me.
- **In arrivo = aspetto da altri**: ciò che altri mi hanno promesso + ciò che io ho chiesto ad altri.

La direzione si decide da **chi deve agire**, mai dal verso della mail:

| Mail | Testo | Direzione |
| ---- | ----- | --------- |
| ricevuta | "Puoi mandarmi il preventivo entro giovedì?" | in uscita |
| ricevuta | "Ti mando i disegni lunedì" | in arrivo |
| inviata da me | "Ti faccio sapere domani" | in uscita |
| inviata da me | "Mandami l'offerta firmata entro il 15" | in arrivo |

Coincide con i suggerimenti già presenti nell'interfaccia (`tasks.item.incomingHint` / `outgoingHint`). L'estrattore manuale è stato corretto il 2026-12-20 con la stessa regola: prima il modello non sapeva quali indirizzi fossero dell'utente e classificava per verso della mail. Ora `extractTaskFromThread` gli passa indirizzo dell'account + alias e segna l'autore di ogni messaggio. Il prompt dell'automatico deve riusare la stessa regola e gli stessi esempi.

## Obiettivi

1. Ogni messaggio nuovo (ricevuto o inviato, Gmail e IMAP) che supera un filtro locale viene analizzato **una sola volta**, sul solo testo nuovo (niente citazioni, inoltri, firme).
2. Tre esiti per ogni impegno trovato: **nuovo** (crea attività), **rinvio** di un'attività automatica aperta dello stesso thread (aggiorna la scadenza, nessun doppione), **forse completata** (segnala, non chiude).
3. Ogni esito porta la **frase esatta** del messaggio; Melo verifica che compaia nel testo e scarta il resto.
4. Il tutto spegnibile da Impostazioni → AI; le attività automatiche nascondibili dalla pagina attività.

## Non obiettivi

- Nessuna analisi retroattiva della posta esistente: si parte dai messaggi sincronizzati dopo l'attivazione.
- Nessun completamento automatico: "forse completata" è sempre una proposta.
- Nessun filtro per etichetta (discusso; non nella prima versione).
- Nessun altro cambiamento all'estrattore manuale (`AiTaskExtractDialog`) oltre alla correzione della direzione già fatta.

## Anti-obiettivi (fallimento anche se "funziona")

- N attività identiche dallo stesso impegno (citazioni, copie Inviata/Posta in arrivo, risincronizzazioni, rinvii).
- Attività create da newsletter, notifiche automatiche, mail in CC massivo.
- Attività "di riserva" quando non c'è un impegno (il comportamento dell'estrattore manuale: qui la risposta vuota è la norma).
- Un impegno perso perché la chiamata AI è caduta durante una pausa per limite di richieste.
- Un'attività cancellata dall'utente che risorge al rinvio successivo.
- Qualunque output AI che invii mail o modifichi messaggi.

## Approcci considerati

- **A. Coda dedicata persistente (scelto).** La sincronizzazione accoda i messaggi che superano il filtro; un controllo periodico li analizza sulla corsia `live`. Sopravvive a pause 429 e riavvii; l'unicità per messaggio è garantita dalla tabella; copre le mail inviate. Costo: una tabella e un checker.
- **B. Chiamata "spara e dimentica" accanto a `processThreadUrgency`.** Meno codice, ma una chiamata rifiutata durante una pausa non viene mai ripetuta (impegno perso in silenzio) e l'urgenza salta i thread il cui ultimo messaggio è dell'utente, cioè proprio le sue promesse.
- **C. Un solo prompt urgenza + impegni.** Zero chiamate in più, ma stesso limite sulle mail inviate e rischio di peggiorare un prompt che oggi funziona.

## Design

### 1. Accodamento

Nessun aggancio dentro le sincronizzazioni (deciso nel piano): il checker legge da `messages`, solo per gli account spuntati, i messaggi con data ≥ momento di attivazione di quell'account che non hanno ancora una riga in coda. Copre Gmail, IMAP e la copia inviata locale senza toccare il codice di sync, e un messaggio arrivato mentre Melo era chiuso viene comunque visto. Solo se `ai_commitment_extraction` è attivo.

Filtro locale, gratuito, deliberatamente permissivo (la precisione la danno modello + verifica della frase):

- escludi bozze, Spam, Cestino;
- escludi messaggi con `list_unsubscribe` o categoria del thread Promotions/Newsletters/Social/Updates quando già nota;
- ricevuti: l'utente (indirizzo dell'account o alias send-as) deve essere in A: oppure il messaggio deve contenere un verbo d'impegno in prima persona del mittente verso l'utente; solo-CC → escluso;
- il testo nuovo deve contenere almeno un indizio temporale o d'impegno, IT + EN (es. `entro`, `domani`, `lunedì…domenica`, `settimana prossima`, date numeriche, `ti mando`, `ti faccio sapere`, `aspetto`, `mi mandi`, `puoi …?`, `by`, `tomorrow`, `next week`, `I'll send`, `could you`, …). L'elenco esatto è del builder; deve stare in un modulo puro con test.

Chi passa viene inserito in `commitment_scan_queue` con `INSERT OR IGNORE`.

### 2. Tabella coda (migrazione nuova)

`commitment_scan_queue(account_id, message_key, message_id, thread_id, direction_hint ('sent'|'received'), status ('pending'|'done'|'failed'), attempts, last_error, created_at, processed_at)`, PK `(account_id, message_key)`.

`message_key` = Message-ID RFC normalizzato (senza `<>`, minuscolo); se manca, l'id locale. Così la copia in Inviata e quella in Posta in arrivo dello stesso messaggio, o un UID rinumerato da DavMail, producono una sola riga. Le righe `done` restano (sono il "già analizzato"); pulizia delle righe più vecchie di 90 giorni.

### 3. Testo nuovo

Solo il corpo del messaggio stesso, mai del thread. Va tolto tutto ciò che è citato: `blockquote`, `.gmail_quote`, intestazioni Outlook/DavMail "Da: … Inviato: …" / "From: … Sent: …", blocchi inoltrati, righe `>`, firme (dopo `--` e contenitori firma noti). Riusare il riconoscimento già presente in `src/utils/forwardedMessage.ts` (quello che comprime le citazioni in lettura) estraendone una funzione pura "testo nuovo", invece di scriverne uno secondo. Testo risultante normalizzato (spazi) e troncato a ~4000 caratteri. Se dopo la pulizia resta vuoto → `done` senza chiamata.

### 4. Elaborazione (checker)

Checker ogni 60 s in `backgroundCheckers`, **solo finestra principale**. Prende un lotto piccolo di `pending` (più vecchi prima), un messaggio per chiamata, `priority: "live"`.

- `AiError('RATE_LIMITED')` → resta `pending`, nessun tentativo consumato, il lotto si ferma.
- Altro errore → `attempts++`; a 3 → `failed` (log su file, nessun avviso all'utente).
- Risposta valida (anche vuota) → applica gli esiti, poi `done`.

### 5. Prompt

Ingresso (dentro `<email_content>`, con la regola anti-istruzioni già usata altrove):

- testo nuovo; mittente; destinatari A:/CC; **data del messaggio** (le date relative si risolvono rispetto a questa, non a oggi: un messaggio accodato ore prima non deve spostare "domani");
- chi è l'utente (indirizzi account + alias) e se il messaggio è suo;
- elenco compatto delle attività automatiche del thread **aperte e scartate**: `#n · direzione · titolo · scadenza · frase d'origine · stato (aperta|scartata)`.

Uscita: solo JSON, array (vuoto se non c'è nulla — detto esplicitamente come caso normale):

```json
[{"action": "new|reschedule|maybe_done",
  "ref": 3,
  "direction": "outgoing|incoming",
  "title": "Inviare a Rossi l'offerta firmata",
  "evidence": "frase copiata parola per parola dal testo",
  "due": "YYYY-MM-DD" | null}]
```

Regole nel prompt: impegno = azione concreta con un responsabile chiaro (utente o interlocutore); un'informazione non è un impegno; cortesie generiche ("ci sentiamo", "fammi sapere") non lo sono; `ref` solo da elenco; un impegno che riprende un'attività scartata → nessun output; il titolo esplicita cosa e chi ("Ricevere da Rossi …", "Inviare a Bianchi …").

### 6. Validazione (codice, non modello)

Ogni voce viene scartata se: `evidence` non compare nel testo nuovo (confronto dopo normalizzazione di spazi, apostrofi/virgolette tipografiche e maiuscole); `action` o `direction` non validi; `ref` assente o non nell'elenco per `reschedule`/`maybe_done`; `ref` che punta a un'attività scartata; titolo vuoto. Data: riusare `resolveDueDate` ma **senza** il default a 48 h — nessuna data → `due_date` NULL. Nessuna attività di riserva.

### 7. Effetti

- **new** → `insertTask` con `priority: 'none'`, direzione, thread collegato, `source = 'auto'`, `source_message_key`; descrizione = «frase» — mittente, data.
- **reschedule** → aggiorna sempre `due_date` (anche se l'utente l'aveva cambiata a mano) e aggiunge alla descrizione «Rinviata dal X al Y: «frase» — mittente, data». Così la data precedente non si perde.
- **maybe_done** → imposta il suggerimento di completamento (frase, mittente, data, message_key). Non chiude.

Colonne nuove su `tasks`: `source` (`'manual'` default | `'auto'`), `source_message_key`, `done_hint_text`, `done_hint_from`, `done_hint_at`, `done_hint_message_key`.

### 8. Attività scartate

Un'attività automatica cancellata dall'utente deve restare nota al prompt (stato "scartata") finché il thread è vivo, altrimenti il rinvio successivo la ricrea. Oggi le attività cancellate vengono eliminate davvero dopo `task_retention_days_deleted` (7 gg): per le `source='auto'` serve una traccia che sopravviva (es. escluderle dalla purga per un periodo più lungo, o una tabella di lapidi minimale titolo+thread). La scelta concreta è del builder; il vincolo è "non risorge".

### 9. Interfaccia

- **Badge `auto`** sulle attività `source='auto'` (`TaskItem`), permanente anche dopo modifiche.
- **Riga "forse completata"** sotto l'attività: `✓? Forse completata: «frase»` + mittente e data, pulsanti **Completa** (completa e azzera il suggerimento) e **Non ancora** (azzera il suggerimento; lo stesso messaggio non lo riproporrà perché già `done`, un messaggio successivo sì).
- **Pagina attività**: menù a tendina delle attività automatiche con tre voci, **"Tutte le attività"** (predefinita), **"Solo attività automatiche"**, **"Nascondi attività automatiche"** (persistito in `settings` come `tasks_show_auto`), e filtro **"Da confermare"** (solo attività con suggerimento di completamento). Funzioni diverse, coesistono. Entrambi compaiono solo quando la funzione è attiva; da spenta si vedono tutte le attività.
- **Impostazioni → AI**: interruttore `ai_commitment_extraction`. Spegnerlo ferma l'accodamento; le righe `pending` restano ma il checker non le elabora.
- **Scelta degli account** (sotto l'interruttore, visibile solo se acceso): una casella per account. Ogni account ha il suo momento di attivazione (`accounts.commitment_enabled_at`): "mail nuove" si conta da quando lo spunti. Alla prima accensione tutti gli account esistenti vengono spuntati; quelli aggiunti dopo partono senza spunta. Togliere la spunta ferma accodamento ed elaborazione per quell'account; la coda resta e riprende se lo rispunti.
- Tutte le stringhe in `en-US.json` e `it-IT.json`. Aggiornare l'Help (`/document-feature`) a lavoro finito.

## Scelte mie (correggibili)

- Default dell'interruttore AI: **spento**. L'utente lo accende; "mail nuove" = da quel momento, per ciascun account da quando è spuntato. Alla prima accensione tutti gli account spuntati, i nuovi account no.
- Nessuna data → nessuna scadenza (non le 48 h dell'estrattore manuale).
- Le date relative si risolvono sulla data del messaggio.
- Un messaggio per chiamata AI (lotti multi-messaggio complicano la verifica della frase e il ritentativo).
- Rinvio aggiorna sempre la data, con la storia in descrizione (decisione presa per semplificare).

## Lasciato al builder

Elenco esatto dei pattern del filtro; forma della traccia per le attività scartate; dimensione del lotto del checker; estrazione della funzione "testo nuovo" da `forwardedMessage.ts`; struttura dei test (servono almeno: filtro, pulizia citazioni con fixture Outlook/DavMail e Gmail, validazione della frase, risoluzione date sulla data del messaggio, idempotenza per Message-ID su copie Inviata/Posta in arrivo, comportamento in pausa 429).
