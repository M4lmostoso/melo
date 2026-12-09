# Inoltro riunione dal calendario — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** pulsante "Inoltra" nel dettaglio di una riunione che inoltra la mail d'invito originale con l'`.ics`, ricevuto dal destinatario come invito vero.

**Architecture:** risoluzione asincrona della mail d'origine (source_message_id → riga invito con stesso UID → candidati per oggetto verificati per UID), poi il normale inoltro del composer; il builder MIME promuove un `.ics` `METHOD:REQUEST` a parte `text/calendar; method=REQUEST`.

**Tech Stack:** React 19, Zustand, Vitest, SQLite via plugin Tauri.

**Spec:** `docs/superpowers/specs/2026-12-09-calendar-forward-invite-design.md`

## Global Constraints

- L'`.ics` dell'organizzatore non viene mai modificato (né ATTENDEE né METHOD).
- Prova di match = UID identico; titolo e mittente servono solo a scegliere i candidati.
- Massimo 5 candidati verificati per apertura del dettaglio.
- Nuove stringhe in `public/locale/en-US.json` **e** `it-IT.json`.
- Niente commit: li decide l'utente (regola in memoria).

## Review Focus

1. Evento di un account solo calendario (CalDAV) con la mail in un altro account → la ricerca dei candidati gira su tutti gli account, il composer si apre sull'account della mail trovata.
2. Candidato con stesso titolo ma UID diverso (riunione ricorrente omonima) → rifiutato.
3. `.ics` CANCEL o REPLY trovato per lo stesso UID → non conta come origine.
4. Modal chiuso prima che la ricerca finisca → nessun setState dopo l'unmount (flag `cancelled`).
5. Allegato `.ics` in base64 su più righe o con CRLF → il rilevamento di `METHOD:REQUEST` decodifica prima di cercare.

---

### Task 1: builder MIME — invito come `text/calendar; method=REQUEST`

**Files:**
- Modify: `src/utils/emailBuilder.ts` (`buildAlternativePart`, blocco allegati in `buildRawEmail`)
- Test: `src/utils/emailBuilder.test.ts`

**Interfaces:**
- Produces: `findRequestInvite(attachments?: EmailAttachment[]): EmailAttachment | null` (export, per i test): primo allegato con `isCalendarInvite(mimeType, filename)` il cui contenuto decodificato (base64 → UTF-8) matcha `/^METHOD:REQUEST\s*$/mi`.

- [ ] **Step 1: test che falliscono** in `emailBuilder.test.ts` (decodificare il raw base64url come fanno i test esistenti):
  - `promotes an ics REQUEST attachment to a text/calendar method=REQUEST alternative part`: un allegato `invite.ics` `text/calendar` con `METHOD:REQUEST` → il raw contiene, dentro la `multipart/alternative`, `Content-Type: text/calendar; charset=UTF-8; method=REQUEST` DOPO `text/html`, e la parte allegato ha `Content-Type: text/calendar; method=REQUEST; name=` e `Content-Disposition: attachment`.
  - `keeps the ics bytes unchanged`: il base64 della parte alternativa e dell'allegato sono uguali al `content` d'ingresso (senza a capo).
  - `does not promote METHOD:REPLY or METHOD:CANCEL`: nessun `method=` nel raw a parte quello che c'era già nel mimeType.
  - `application/ics with .ics filename is detected`.
  - `non-calendar attachments are unchanged`.
- [ ] **Step 2:** `npx vitest run src/utils/emailBuilder.test.ts` → i nuovi test FALLISCONO.
- [ ] **Step 3: implementazione.** `buildAlternativePart(boundary, htmlBody, calendarBase64?: string)` aggiunge la terza parte (`Content-Transfer-Encoding: base64`, righe con `chunkBase64`) prima del boundary di chiusura. In `buildRawEmail` calcolare `invite = findRequestInvite(draft.attachments)` una volta, passarlo a tutte e tre le chiamate di `buildAlternativePart`; per l'allegato `invite`, Content-Type `text/calendar; method=REQUEST; <name param>`. Nessun `lines.push(...array)` (vedi gotcha in CLAUDE.md).
- [ ] **Step 4:** rilanciare il file di test → PASS, compresi i test già esistenti.

### Task 2: allegato calendario inline nell'inoltro

**Files:**
- Modify: `src/services/email/forwardAttachments.ts:16-19`
- Test: `src/services/email/forwardAttachments.test.ts` (nuovo; mock di `../db/attachments` e `./providerFactory` con `vi.mock`)

- [ ] **Step 1: test che falliscono:** `includes an inline text/calendar part, named invite.ics when it has no filename`; `still excludes other inline parts (e.g. image/png is_inline=1)`.
- [ ] **Step 2:** `npx vitest run src/services/email/forwardAttachments.test.ts` → FAIL.
- [ ] **Step 3:** il filtro tiene `a` se è fetchable e (`!a.is_inline && a.filename`) oppure `isCalendarInvite(a.mime_type, a.filename)`; `filename ?? "invite.ics"` per le parti calendario.
- [ ] **Step 4:** test → PASS.

### Task 3: trovare la mail d'invito di un evento

**Files:**
- Create: `src/services/calendar/inviteSource.ts`
- Modify: `src/services/db/calendarEvents.ts` (query), `src/services/db/attachments.ts` (query candidati)
- Test: `src/services/calendar/inviteSource.test.ts`

**Interfaces:**
- Consumes: `fetchIcsContent(att: DbAttachment)` e `parseVEvent`/`extractIcsMethod` (`icalHelper.ts`), `getMessagesByIds`.
- Produces:
  - `findInviteSource(event: DbCalendarEvent): Promise<InviteSource | null>`
  - `interface InviteSource { accountId: string; messageId: string; threadId: string }`
  - `getInviteMessageIdByUid(accountId: string, uid: string): Promise<string | null>` in `calendarEvents.ts` (riga con `source_message_id IS NOT NULL`, la più recente).
  - `getCalendarAttachmentCandidates(summary: string, limit: number): Promise<DbAttachment[]>` in `attachments.ts`: tutti gli account, allegati con `mime_type LIKE '%calendar%' OR mime_type LIKE '%ics%' OR filename LIKE '%.ics'`, JOIN `messages` con `is_trashed = 0` e `subject LIKE '%' || $1 || '%'`, `ORDER BY m.date DESC LIMIT $2`.

Ordine: (1) `event.source_message_id` (account = `event.account_id`) → (2) `getInviteMessageIdByUid` → (3) se `event.uid` e `event.summary`: candidati (limit 5), per ognuno `fetchIcsContent`; accetta il primo con UID uguale a `event.uid` e METHOD diverso da `CANCEL`/`REPLY` (assente = accettato). Errori di fetch su un candidato → si passa al successivo. Per (1)/(2) il messaggio deve esistere in `messages` (altrimenti si prosegue); `threadId` viene dalla riga del messaggio.

- [ ] **Step 1: test che falliscono** (mock dei moduli db + `fetchIcsContent`): `uses source_message_id when present`; `falls back to an invite row with the same uid`; `verifies candidates by UID and skips a same-title event with another UID`; `skips CANCEL/REPLY ics`; `returns null without uid`; `continues after a candidate fetch error`; `caps verification at 5 candidates`.
- [ ] **Step 2:** `npx vitest run src/services/calendar/inviteSource.test.ts` → FAIL.
- [ ] **Step 3:** implementare `inviteSource.ts` e le due query.
- [ ] **Step 4:** test → PASS.

### Task 4: pulsante Inoltra + helper di inoltro condiviso

**Files:**
- Create: `src/utils/openForward.ts`
- Modify: `src/components/ui/ContextMenuPortal.tsx` (`handleForward` ~riga 698 usa l'helper), `src/components/calendar/EventDetailModal.tsx`, `public/locale/en-US.json`, `public/locale/it-IT.json`
- Test: `src/utils/openForward.test.ts`

**Interfaces:**
- Consumes: `findInviteSource` (Task 3).
- Produces: `openForwardComposer(accountId: string, threadId: string, messageId: string): Promise<void>`. Riprende la logica attuale di `handleForward`: `getMessagesForThread`, slice fino al messaggio, `buildForwardQuote`, `message_id_header`, `useComposerStore.getState().openComposer({ mode: "forward", to: [], subject: \`Fwd: ${subject}\`, quotedHtml, threadId, inReplyToMessageId, forwardSourceMessageId: messageId, accountId })`.

- [ ] **Step 1: test che falliscono:** `opens the composer in forward mode on the given account with forwardSourceMessageId`; `subject is "Fwd: <subject>"`.
- [ ] **Step 2:** `npx vitest run src/utils/openForward.test.ts` → FAIL.
- [ ] **Step 3:** implementare l'helper; in `ContextMenuPortal` `handleForward` lo chiama (stesso comportamento, più `accountId`).
- [ ] **Step 4:** in `EventDetailModal`: `useEffect` su `event.id` → `findInviteSource(event)` con flag `cancelled`; se trovato, pulsante `variant="secondary" size="sm" icon={<Forward size={14} />}` accanto a Modifica, etichetta `t("calendar.forwardInvite")`; al click `openForwardComposer(...)` e poi `onClose()`. Chiavi: en `"forwardInvite": "Forward"`, it `"forwardInvite": "Inoltra"` sotto `calendar`.
- [ ] **Step 5:** `npx vitest run src/utils/openForward.test.ts src/components/calendar` → PASS.

### Task 5: verifica finale

- [ ] `npx tsc --noEmit` → nessun errore.
- [ ] `npm run test` → tutto verde (o gli stessi fallimenti di prima, segnalati).
