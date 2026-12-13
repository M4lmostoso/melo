# Idee da Nimbra — seconda parte

Piano di lavoro temporaneo: si cancella quando è completato. Segue il primo giro (scorciatoie account, ultime destinazioni, snooze, blocca mittente, filtri IMAP, annulla azioni), già chiuso.

Ordine proposto: dal più piccolo e sicuro al più grande. Ogni punto si chiude con `tsc`, suite completa (`NODE_ENV=test npx vitest run`), stringhe in **tutti** i file di `public/locale/`, pagina Help (`/document-feature`) e una prova a mano nell'app.

---

## 1. Il rosso solo per le azioni distruttive

**Oggi:** circa 190 usi di rosso nei componenti: 150 con il token `danger`, 37 con `red-*` scritto a mano (`text-red-400`, `bg-red-500/5`, `hover:bg-red-700` nel `Button`). Il rosso indica insieme cose diverse: azioni distruttive (elimina, svuota cestino), errori (validazione, invio fallito), avvisi di sicurezza (phishing) e semplici stati (attività scadute, invito rifiutato, urgenze).

**Decisione da prendere prima:** cosa resta rosso. Proposta:
- **rosso (`danger`)**: azioni che distruggono dati o non si possono annullare, ed errori veri ("non riuscito");
- **ambra (`warning`)**: stati e avvisi che chiedono attenzione ma non sono errori (scaduto, urgente, rifiutato, account da riautorizzare);
- **phishing**: resta rosso, perché è un avviso di sicurezza. Da confermare.

**Passi:**
- [x] Inventario: una tabella file → uso → categoria (azione distruttiva / errore / avviso / stato) per i circa 190 usi. Da `grep -rnoE "(text|bg|border|ring)-(danger|red-[0-9]+)" src/components`.
- [x] Token: sostituire i 37 `red-*` scritti a mano con `danger` o `warning`; aggiungere `--color-danger-hover` in `globals.css` (chiaro e scuro) e usarlo nel `Button` al posto di `hover:bg-red-700`.
- [x] Spostare su `warning` gli usi della categoria "stato/avviso" (attività scadute in `TaskItem`/`TaskGroup`, badge dell'invito in `CalendarInviteWidget`, ecc.).
- [x] Azioni distruttive senza rosso (le conferme esistenti erano già `danger`; aggiunta la conferma, prima assente, a Rimuovi account): controllare che ogni conferma di eliminazione definitiva, svuota cestino, rimuovi account usi `variant="danger"`. Le azioni annullabili (archivia, cestina con Z) **non** sono rosse.
- [x] Una regola nel CLAUDE.md (sezione Styling), da proporre e far approvare prima di scriverla.
- [x] Test: `src/styles/semanticColors.test.ts` fallisce se in `src/` ricompare un `red-*` scritto a mano. Resta la prova a mano in chiaro e scuro.

**Rischio:** basso, solo aspetto. Attenzione al contrasto dell'ambra su sfondo chiaro (testo piccolo).

---

## 2. Suggerimenti di scorciatoia sui pulsanti, solo quando funzionano

**Oggi:** la keymap sta in `shortcutStore` (`keyMap`, con le personalizzazioni in `custom_shortcuts`). I tasti sono mostrati a mano in 8 componenti con `<kbd>` e in alcuni `title`, scritti fissi: se l'utente cambia un tasto, il suggerimento resta vecchio. Il menu contestuale mostra `h` per "Posticipa", ma `h` non è collegato a niente.

**Passi:**
- [ ] **Una sola fonte:** `useShortcutKey(actionId)` restituisce il tasto attuale formattato per la piattaforma (⌘ su macOS, Ctrl altrove), oppure `null` se l'azione non ha tasto.
- [ ] **Disponibilità:** `isShortcutAvailable(actionId)`, con le stesse condizioni che `executeAction` in `useKeyboardShortcuts.ts` controlla già (thread selezionato, vista Cestino/Bozze/Spam, account attivo, finestra di annullamento aperta per `z`). Le condizioni vanno estratte in una funzione condivisa, così suggerimento e tasto non possono divergere.
- [ ] **Componente** `ShortcutHint` (`<kbd>` piccolo): non mostra niente se il tasto non c'è o l'azione non è disponibile.
- [ ] **Dove:** pulsanti dell'ActionBar (nel tooltip, "Archivia · E"), voci del menu contestuale, CommandPalette, dialog "Sposta in". Sostituire i `<kbd>` fissi esistenti.
- [ ] **`h` per Posticipa:** o lo si collega davvero (aggiungere `action.snooze` a `shortcuts.ts` e aprire il dialog), o lo si toglie dal menu. Proposta: collegarlo.
- [ ] **Test:**
  - `isShortcutAvailable` per ogni azione con e senza thread selezionato, nelle viste speciali;
  - un tasto personalizzato in `shortcutStore` cambia il suggerimento;
  - un controllo che ogni tasto mostrato in un menu esista nella keymap (avrebbe trovato il caso `h`).

**Rischio:** medio-basso. Il punto delicato è l'estrazione delle condizioni da `executeAction` senza cambiare il comportamento dei tasti: prima scrivere i test sul comportamento attuale.

---

## 3. Backup e importazione delle impostazioni

**Oggi:** non esiste. La tabella `settings` mescola preferenze dell'utente, chiavi API e password (alcune cifrate, la chiave sta nel portachiavi), stato interno (`*_done_*`, `*_repair_v1`, `ai_rate_limit_state`, `ai_model_catalog_*`, `contacts_sync_token_*`) e chiavi per account (`blocked_label_id_<acc>`, `recent_move_targets_<acc>`, `smtp_files_sent_copy_<acc>`).

**Decisione da prendere prima:** cosa entra nel file.
- **Versione 1, proposta:** solo le preferenze globali (aspetto, lettura, notifiche, suoni, AI senza chiavi, scorciatoie personalizzate, configurazione della sidebar, finestra di annullamento, ecc.).
- **Versione 2, eventuale:** dati per account (firme, modelli, filtri, azioni rapide, smart folder, VIP, mittenti bloccati). Hanno `account_id`, che su un'altra macchina è diverso: vanno abbinati per indirizzo email dell'account, e quelli senza account corrispondente vanno mostrati, non scartati in silenzio. Etichette e collegamenti etichetta→cartella IMAP restano fuori: dipendono dalle cartelle del server.

**Passi (versione 1):**
- [ ] **Registro delle chiavi esportabili** (`src/services/settings/exportableSettings.ts`): lista bianca esplicita, ogni voce con tipo e validazione (`"5" | "10" | ...`, booleano, JSON). Una chiave nuova non entra nel backup finché non la si aggiunge lì.
- [ ] **Esclusioni con un test:** il test fallisce se nel registro compare una chiave che contiene `api_key`, `password`, `secret`, `token`, `client_id`, `_done`, `_repair`, `rate_limit`, `catalog`, o che finisce con un id di account.
- [ ] **Formato del file:** JSON con `format: "melo-settings"`, `version: 1`, versione dell'app, data, e `settings: { chiave: valore }`. Nessun dato personale oltre alle preferenze.
- [ ] **Esporta:** Impostazioni → Generali (o una sezione "Backup"): salva il file con il dialog di Tauri (`plugin-dialog` + `plugin-fs`; permessi già presenti, da verificare in `capabilities/default.json`).
- [ ] **Importa:**
  - legge il file, rifiuta formato o versione sconosciuti;
  - mostra un'anteprima: quante impostazioni cambiano, quali chiavi sono sconosciute (ignorate);
  - applica solo le chiavi del registro che passano la validazione;
  - poi ricarica ciò che legge le impostazioni all'avvio (tema, keymap, ecc.). La cosa più semplice e sicura è chiedere un riavvio di Melo.
- [ ] **Test:**
  - esporta → importa su un DB vuoto → stesse preferenze;
  - un file con chiavi API, chiavi sconosciute o valori non validi non scrive niente di quelle chiavi;
  - un file di un'altra versione viene rifiutato con un messaggio chiaro.

**Rischio:** medio. Il pericolo vero è far uscire un segreto o importare stato interno che confonde i backfill: per questo la lista bianca e il test sulle esclusioni.
