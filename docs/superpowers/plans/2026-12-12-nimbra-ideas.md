# Idee da Nimbra — piano di lavoro (temporaneo)

> Traccia da seguire, da cancellare a lavoro finito. Ordine = ordine di esecuzione.
> Ogni stringa nuova va in `public/locale/en-US.json` **e** `it-IT.json`. Niente commit senza richiesta.

---

## 1. Cmd+1…9 → cambia account

- [x] In `src/hooks/useKeyboardShortcuts.ts`: `mod+1..9` → `accountStore.setActiveAccount(accounts[n-1].id)`, con l'ordine della lista nella sidebar/`AccountSwitcher`.
- [x] Ignorare se n > numero di account e se il focus è in un input o nel composer.
- [x] Mostrare l'hint `⌘1` … accanto agli account in `AccountSwitcher.tsx`.
- [x] Aggiungere a `docs/keyboard-shortcuts.md` e all'help delle scorciatoie.
- [x] Test: lo store cambia account. Con `mod+5` e 2 account non succede niente.
- [x] Cmd+0 → vista unificata (resta nella cartella se ha la versione globale, altrimenti va all'Inbox unificata).

## 2. Ultime destinazioni su 1-2-3 in "Sposta in" (V)

- [x] Salvare in `settings` `recent_move_targets_<accountId>`: JSON con al massimo 6 **id di etichetta** (se ne mostrano 3) (mai percorsi di cartella), MRU.
- [x] Aggiornare la lista dopo ogni spostamento riuscito: dialog, drag&drop, menu contestuale.
- [x] `MoveToFolderDialog.tsx`: sezione "Recenti" in cima, tasti `1` `2` `3` attivi solo mentre la ricerca è vuota (altrimenti si digitano).
- [x] Scartare dalla lista le etichette che non esistono più.
- [x] Test: ordine MRU, niente duplicati, id eliminato scartato.

## 3. Snooze: fino alla data, oppure fino alla prima risposta

Lo snooze è solo locale e il sync (sink Rust + vari percorsi JS) rimette INBOX ricostruendo le etichette: senza un blocco, uno snooze non poteva "tenere" contro le risposte.

- [x] Migrazione 74: `threads.snooze_since`.
- [x] Migrazione 75: `threads.snooze_until_reply` + trigger `trg_thread_labels_snooze_hold` (INBOX inserito su un thread con `is_snoozed = 1` → SNOOZED). Chiude gli snooze che un sync aveva già riportato in Inbox.
- [x] `snoozeManager.ts`: modo normale = nascosto fino alla data, risposte comprese; `snooze_until_reply` = finisce alla prima risposta di altri (alias esclusi) e torna in Inbox. Ogni fine snooze azzera `is_snoozed` PRIMA di rimettere INBOX. Al risveglio si toglie SNOOZED; il controllo rimette SNOOZED se un rebuild l'ha perso. Esecuzioni sovrapposte condividono un solo giro.
- [x] Sync IMAP e Gmail: notifiche soppresse per gli snooze normali (`[notify] suppressed (snoozed thread)`); controllo snooze subito dopo il salvataggio, così un until-reply torna insieme alla notifica.
- [x] `emailActions.ts`: archivia / cestina / spam / sposta in cartella / sposta in Inbox chiudono lo snooze prima di toccare le etichette. Anche un'etichetta associata a una cartella IMAP (`imap_folder_label_mappings`), perché sposta davvero i messaggi; i tag senza cartella e le etichette Gmail no.
- [x] `SnoozeDialog`: casella "Torna prima se qualcuno risponde" (ricordata in `snooze_until_reply`).
- [x] Controllo condiviso `db/threadReplies.ts`, usato anche da `followupManager.ts` (corregge il problema degli alias).
- [x] Pulsante "Annulla posticipo" (ActionBar + menu contestuale).
- [x] Test su SQLite vero con il trigger della migrazione.

## 4. Blocca mittente

Non con una regola filtro: i filtri girano solo nel sync Gmail (dopo le notifiche) e "Da" è una sottostringa di nome+indirizzo.

- [x] Migrazione 76: `blocked_senders (account_id, address)`, indirizzo esatto minuscolo.
- [x] `db/blockedSenders.ts`: thread "solo suoi" = posta da lui + eventualmente mie risposte (qualsiasi alias); le conversazioni di gruppo non vengono mai spostate, solo silenziate.
- [x] `services/blockedSenders.ts`: etichetta "Bloccati" creata al primo uso e ricordata per id (`blocked_label_id_<account>`); etichetta + archivia + letto via `emailActions`; se l'etichetta è collegata a una cartella IMAP niente archivia (la sposta già lì).
- [x] Sync IMAP e Gmail: notifica soppressa (`[notify] suppressed (blocked sender)`), thread archiviati dopo il salvataggio.
- [x] Menu contestuale messaggio e thread (ultimo mittente che non sono io) → conferma (`BlockSenderDialog`) → applica anche ai thread già in Inbox.
- [x] Impostazioni → Persone → Mittenti bloccati, con Sblocca.
- [x] Test (DB su SQLite vero, servizio, dialog).

## 4b. Filtri su IMAP (scoperto durante il punto 4)

`applyFiltersToMessages` viene chiamato solo da `gmail/sync.ts`: sugli account IMAP i filtri creati in Impostazioni → Regole non fanno nulla. Su Gmail girano dopo le notifiche, quindi "segna come letto" non evita la notifica.

- [x] Chiamare i filtri anche dal sync IMAP, sulla posta nuova, dopo il salvataggio.
- [x] Valutare di applicarli prima delle notifiche (o sopprimere le notifiche dei thread che un filtro archivia / segna come letti).
- [x] Verificare le azioni su IMAP: "applica etichetta" è solo un tag locale se l'etichetta non è collegata a una cartella.

## 5. Annulla per ogni azione (Z)

**Principio:** non eseguire mai l'operazione inversa sul server. L'azione resta nella coda per qualche secondo e Annulla la toglie prima che parta: niente UID cambiati, niente tombstone in `deleted_imap_uids`, niente rinumerazioni di DavMail.

Infrastruttura già presente (dall'annulla invio): `status='undo'` in `pending_operations`, `cancelUndoOperation`, `claimUndoOperation`, `promoteExpiredUndoOperations`.

- [x] **Coda:** generalizzare `enqueueUndoSend` in `enqueueUndoable(accountId, type, resourceId, params, delaySec)`.
- [x] **Sync — punto critico:** `getPendingOpResourceIds` (e `getPendingOpsForResource`) oggi guardano solo `status='pending'`. Vanno estesi a `'undo'`, altrimenti un delta sync nella finestra di annulla legge lo stato del server e rimette il thread in Inbox.
- [x] **`executeEmailAction`:** opzione `{ undoable: true }`. Esegue aggiornamento ottimistico e DB locale come oggi, ma invece di chiamare il provider:
  - fa uno snapshot dello stato locale (etichette del thread + `is_read`/`is_starred`/`is_trashed` dei messaggi);
  - accoda in `undo`.
- [x] **Esecuzione:** nella finestra principale un timer claima la riga (CAS) alla scadenza e la esegue; se la finestra muore, la promuove il processore della coda (stesso schema dell'annulla invio).
- [x] **Annulla:** `cancelUndoOperation` → ripristino dello snapshot nel DB locale + `revertOptimisticUpdate` + `melo-sync-done`. Se il CAS fallisce (già partita): toast "troppo tardi per annullare", mai finto successo.
- [x] **Azioni coperte:** archivia, cestina, sposta, aggiungi/rimuovi etichetta, spam, segna letto/non letto. **Escluse:** eliminazione definitiva (resta la conferma), invio (ha già il suo meccanismo), spostamento tra account (`crossAccountMove`).
- [x] **UI:**
  - `toastStore` acquista un'`action?: { label, run }` e una durata;
  - toast "Archiviato · Annulla" / "Spostato in Clienti/Acme · Annulla";
  - tasto `Z` = annulla l'ultima azione ancora annullabile;
  - azioni in blocco → un solo toast "12 thread archiviati · Annulla".
- [x] **Impostazione:** durata della finestra (0 = disattivato, default 5 s).
- [x] **Offline:** la riga resta comunque in coda. Se scade mentre si è offline diventa `pending` e parte alla riconnessione: nessun caso speciale.
- [x] **Test:**
  - annulla prima della scadenza → nessuna chiamata al provider e stato locale identico a prima;
  - annulla dopo il claim → niente rollback, solo il toast;
  - sync durante la finestra → il thread non torna in Inbox;
  - riavvio con righe `undo` → promosse ed eseguite (`queueRecovery`).

## Dopo (non in questo giro)

- Regola "rosso solo per le azioni distruttive": controllo dei colori esistenti.
- Backup e import delle impostazioni: lista bianca di chiavi, mai chiavi API, password o stato interno (`*_done_*`, `ai_rate_limit_state`).
- Scorciatoie mostrate sui bottoni, solo quando sono attive, a partire dalla keymap di `shortcutStore`.
- Temi completi.
