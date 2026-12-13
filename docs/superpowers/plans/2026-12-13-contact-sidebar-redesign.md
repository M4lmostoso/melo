# Contact Sidebar Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the contact sidebar as an auto-filled identity header (name, role · company, email, phones) plus four bottom-anchored accordion cards (Notes, Conversations, Others at @domain, Files), backed by a participants index.

**Architecture:** Data lives on `contacts` (new columns) and a new `message_participants` table. Profile filling is a pipeline in `src/services/contacts/` — manual > Google > signature regex > AI (company/role only, `auto` lane). The UI splits `ContactSidebar.tsx` into a header component and a cards component.

**Tech Stack:** React 19, Zustand, Tailwind v4, Tauri SQL plugin (SQLite), Vitest + jsdom.

**Spec:** `docs/superpowers/specs/2026-12-13-contact-sidebar-redesign-design.md`

## Global Constraints

- Every visible string through `t()`, added to BOTH `public/locale/en-US.json` and `public/locale/it-IT.json` under `email.contactSidebar.*`.
- Classic UI must stay pixel-identical outside this panel; cards look only via `cards:` classes. The sidebar root keeps `overflow-y-auto` and must not get `cards:overflow-hidden` (existing test in `ContactSidebar.test.tsx`).
- AI only through `aiService` (`callAi` → `getActiveProvider`), `priority: "auto"`, never a raw SDK.
- `executeAtomicBatch` SQL uses `?N` placeholders; plugin `db.select/execute` uses `$N`.
- Heavy one-time work: main window only (`indexMaintenance`) + atomic claim row in `settings` (`INSERT OR IGNORE`).
- Emails always stored via `normalizeEmail()`.
- Missing role/company → render nothing (no placeholder, no empty line).
- Fields listed in `manual_fields` are never overwritten by automation.
- Lists: 20 conversations, 20 files (search covers all, limit 100), colleagues unlimited; every card body scrolls internally; open card min height = 4 rows.
- No commits without the user's explicit OK (user preference) — commit steps below are run only once the user has approved committing.

## Review Focus

1. A signature with no phone but a date/order number/IBAN-like digits (e.g. `Ordine 2024-00123`, `P.IVA 01234567890`) — must not become a phone. → test in Task 3.
2. Contact who only ever *received* mail from the user (never wrote) — Conversations must still list those threads once indexed. → test in Task 6.
3. Window shorter than header + 4 rows — the card keeps min height and the root scrolls. → test in Task 9 (class assertions).
4. AI paused/rate-limited or no provider — extraction must silently leave fields empty and not mark the hash as done, so it retries later. → test in Task 5.
5. Contact with no `contacts` row (unknown sender) opened in the sidebar — extraction creates the row without changing `frequency`. → test in Task 4.

---

### Task 1: Migration 77 — profile columns + participants table

**Files:**
- Modify: `src/services/db/migrations/imap.ts` (append after version 76)
- Test: `src/services/db/migrations.test.ts` (read it first; follow its pattern)

**Interfaces:**
- Produces: columns `contacts.company TEXT`, `contacts.job_title TEXT`, `contacts.phones TEXT` (JSON), `contacts.manual_fields TEXT` (JSON array), `contacts.extracted_sig_hash TEXT`, `contacts.extracted_at INTEGER`; table `message_participants(account_id, message_id, thread_id, email, role, date, PRIMARY KEY(account_id, message_id, email, role))` + `idx_participants_email_date ON (email, date DESC)`.

- [ ] **Step 1:** Add test asserting version 77 exists and its SQL contains `CREATE TABLE IF NOT EXISTS message_participants` and `ADD COLUMN manual_fields`.
- [ ] **Step 2:** `npx vitest run src/services/db/migrations.test.ts` → FAIL.
- [ ] **Step 3:** Add migration `{ version: 77, description: …, sql: … }` with the DDL above (one `ALTER TABLE` per column; `IF NOT EXISTS` on table/index).
- [ ] **Step 4:** Re-run → PASS.
- [ ] **Step 5:** Commit `feat(db): contact profile columns and message participants table`.

### Task 2: `titleCaseName`

**Files:**
- Create: `src/utils/titleCaseName.ts`, `src/utils/titleCaseName.test.ts`

**Interfaces:**
- Produces: `titleCaseName(name: string): string`

- [ ] **Step 1: Tests**

```ts
expect(titleCaseName("MARIO ROSSI")).toBe("Mario Rossi");
expect(titleCaseName("mario rossi")).toBe("Mario Rossi");
expect(titleCaseName("anna-maria d'angelo")).toBe("Anna-Maria D'Angelo");
expect(titleCaseName("luca de santis")).toBe("Luca De Santis");
expect(titleCaseName("  giulia   verdi ")).toBe("Giulia Verdi");
expect(titleCaseName("")).toBe("");
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement (lowercase, uppercase first letter after start/space/`-`/`'`/`’`, collapse whitespace). **Step 4:** PASS. **Step 5:** Commit.

### Task 3: Signature block + phone extraction

**Files:**
- Create: `src/services/contacts/signatureParse.ts`, `src/services/contacts/signatureParse.test.ts`

**Interfaces:**
- Produces:
  - `type PhoneType = "mobile" | "work" | "other"`
  - `interface ContactPhone { value: string; type: PhoneType | null; source: "google" | "signature" | "manual" }`
  - `extractSignatureBlock(bodyText: string): string` — drops quoted parts (lines starting `>`, from `On … wrote:` / `Il … ha scritto:` / `-----Original Message-----` / `Da:`+`Inviato:` headers onward), returns the last ≤15 non-empty lines.
  - `extractPhones(block: string): ContactPhone[]` — `source: "signature"`, deduped by digits-only key.
  - `hashSignatureBlock(block: string): string` — stable, e.g. FNV-1a hex of whitespace-normalised text.

- [ ] **Step 1: Tests**
  - `"Mario Rossi\nCell. +39 333 123 4567\nTel 02 1234567"` → two phones, types `mobile`, `work`.
  - `"Fax: 02 7654321"` → `[]` (fax dropped).
  - `"Ordine 2024-00123\nP.IVA 01234567890\n12/03/2025"` → `[]` (Review Focus 1). Rule: require a label word (tel/telefono/phone/cell/cellulare/mobile/mob/m./t./ufficio/office) on the line OR a leading `+`/`00` country prefix; 6–15 digits.
  - `extractSignatureBlock` stops before `"Il giorno lun 3 mar 2025 Mario ha scritto:"` and ignores `>`-lines.
  - `hashSignatureBlock("a  b")` equals `hashSignatureBlock("a b")`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit.

### Task 4: Contact profile DB layer

**Files:**
- Modify: `src/services/db/contacts.ts`
- Test: `src/services/db/contacts.test.ts` (read first; extend its mocked-db pattern)

**Interfaces:**
- Consumes: `ContactPhone` (Task 3).
- Produces:
  - `DbContact` gains `company`, `job_title`, `phones`, `manual_fields`, `extracted_sig_hash`, `extracted_at` (raw strings/numbers, nullable).
  - `type ProfileField = "display_name" | "company" | "job_title" | "phones"`
  - `interface ContactProfile { displayName: string | null; company: string | null; jobTitle: string | null; phones: ContactPhone[]; manualFields: ProfileField[] }`
  - `toContactProfile(c: DbContact): ContactProfile` (tolerates bad JSON → `[]`)
  - `ensureContactRow(email: string, name: string | null): Promise<DbContact>` — inserts if missing **without** touching `frequency` on an existing row.
  - `saveManualProfileField(email: string, field: ProfileField, value: string | ContactPhone[] | null): Promise<void>` — writes value and adds field to `manual_fields`.
  - `saveExtractedProfile(email: string, patch: { displayName?: string | null; company?: string | null; jobTitle?: string | null; phones?: ContactPhone[] }, sigHash: string | null): Promise<void>` — skips any field in `manual_fields`; sets `extracted_sig_hash`/`extracted_at` only when `sigHash` is non-null.
  - `mergePhones(existing: ContactPhone[], incoming: ContactPhone[], source: "google" | "signature"): ContactPhone[]` — keeps `manual` and other-source entries, replaces entries of `source`, dedup by digits.
  - `getAllContactsFromSameDomain(email: string): Promise<SameDomainContact[]>` (no limit; public domains → `[]`).
  - `ContactAttachment` gains `id`, `message_id`, `account_id`; `getAttachmentsFromContact(email, limit = 20)`; `searchContactAttachments(email: string, query: string, limit = 100): Promise<ContactAttachment[]>` (filename `LIKE`, escaped `%`/`_`).
  - `searchContacts`/`getAllContacts` untouched.

- [ ] **Step 1: Tests** — `mergePhones` keeps manual, replaces old signature entries; `saveExtractedProfile` doesn't write `company` when manual; `ensureContactRow` on missing row inserts with default frequency and on existing row issues no UPDATE of frequency (Review Focus 5); `toContactProfile` with `phones = "not json"` → `phones: []`; `searchContactAttachments` escapes `50%`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit.

### Task 5: Profile extraction pipeline (signature + AI)

**Files:**
- Modify: `src/services/ai/prompts.ts` (add `CONTACT_PROFILE_PROMPT`), `src/services/ai/aiService.ts`
- Create: `src/services/contacts/contactProfile.ts`, `src/services/contacts/contactProfile.test.ts`

**Interfaces:**
- Consumes: Tasks 3, 4.
- Produces:
  - `extractCompanyAndRole(signatureBlock: string): Promise<{ company: string | null; jobTitle: string | null }>` in `aiService` — `callAi(CONTACT_PROFILE_PROMPT, block, { priority: "auto", skipSoul: true, skipLanguage: true })`; parse first JSON object `{ "company", "job_title" }`; empty strings → null; throws on unparseable answer.
  - `refreshContactProfile(email: string, name: string | null): Promise<ContactProfile>` in `contactProfile.ts`:
    1. `ensureContactRow`.
    2. Load latest 3 messages `from_address = email`, non-draft, not spam/trash, `body_text` not null; concatenate their `extractSignatureBlock`s → use the newest non-empty block.
    3. If hash equals `extracted_sig_hash` → return current profile.
    4. Phones: `mergePhones(existing, extractPhones(block), "signature")`; save immediately with `sigHash = null`.
    5. Unless both `company` and `job_title` are manual and `isAiAvailable()`: call `extractCompanyAndRole`; on success `saveExtractedProfile(..., hash)`; on any error (incl. `RATE_LIMITED`) log `console.warn("[contact-profile] …")` and leave hash unset (Review Focus 4).
    6. If `name` looks like only a local part / is null and AI returned nothing for name: leave display_name alone.
- Prompt copy: system prompt asks for strict JSON, null when absent, never invent; company = organisation name only (no legal suffix stripping required).

- [ ] **Step 1: Tests** (mock db helpers + `extractCompanyAndRole`): same hash → AI not called; AI throws `AiError('RATE_LIMITED')` → phones saved, hash NOT saved; both fields manual → AI not called; AI returns `{company:"Acme", job_title:""}` → `jobTitle: null`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit.

### Task 6: Participants indexer + conversations query

**Files:**
- Create: `src/services/contacts/participantsIndex.ts`, `src/services/contacts/participantsIndex.test.ts`
- Modify: `src/services/db/contacts.ts` (`getRecentThreadsWithContact`), `src/App.tsx` (start indexer in the main window after `startBackgroundSync`, and on `melo-sync-done`)

**Interfaces:**
- Produces:
  - `participantRows(msg: { account_id; id; thread_id; from_address; to_addresses; cc_addresses; date }): { email: string; role: "from" | "to" | "cc" }[]` (pure; via `parseAddressList` + `normalizeEmail`; dedups; skips empty).
  - `runParticipantsIndexer(opts?: { batchSize?: number }): Promise<{ indexed: number; done: boolean }>` — single-flight; claim row `participants_index_claim` in `settings` via `INSERT OR IGNORE` for the backfill run; cursor `participants_index_cursor` (rowid); batches of 500 selecting only `rowid, account_id, id, thread_id, from_address, to_addresses, cc_addresses, date`; writes `INSERT OR REPLACE INTO message_participants … (?1…)` through `executeAtomicBatch` together with the cursor update; yields (`await new Promise(r => setTimeout(r, 0))`) between batches; sets `participants_index_backfill_done = '1'` when a batch returns fewer rows than the batch size.
  - `isParticipantsIndexReady(): Promise<boolean>`.
  - `getRecentThreadsWithContact(email, limit = 20)` — when ready: `SELECT DISTINCT t.id, t.subject, t.last_message_at FROM message_participants p JOIN threads t ON t.account_id = p.account_id AND t.id = p.thread_id WHERE p.email = $1 ORDER BY t.last_message_at DESC LIMIT $2`; otherwise the current from-address query with limit 20.
- Called only from the main window (not ThreadWindow/PreviewWindow).

- [ ] **Step 1: Tests** — `participantRows` for `to: "Mario <MARIO@acme.it>, b@x.it"`, `cc: null` → `mario@acme.it` (to), `b@x.it` (to), plus from; indexer advances cursor and marks done on a short batch; `getRecentThreadsWithContact` uses the participants SQL when ready and the from-address SQL otherwise (Review Focus 2: a thread where the contact is only in `to` is returned via the participants branch).
- [ ] **Step 2:** FAIL. **Step 3:** Implement + wire in `App.tsx`. **Step 4:** PASS. **Step 5:** Commit.

### Task 7: Google Contacts phones + organisations

**Files:**
- Modify: `src/services/contacts/googleContacts.ts`, `src/services/db/contacts.ts` (`importContact`)
- Test: `src/services/contacts/googleContacts.test.ts` (create if absent)

**Interfaces:**
- Consumes: `mergePhones`, `saveExtractedProfile` (Task 4).
- Produces: `personFields` = `names,emailAddresses,phoneNumbers,photos,organizations` in both calls; `GoogleContact.organizations?: { name?: string; title?: string }[]`; `importContact(email, displayName, extras?: { phones?: ContactPhone[]; company?: string | null; jobTitle?: string | null })`; Google phone types map `mobile`→mobile, `work`/`main`→work, else other; source `"google"`. On first run per account, if `google_contacts_extras_backfill_done_<accountId>` is unset, ignore the stored syncToken (full sync) then set the flag.

- [ ] **Step 1: Tests** — a person with `phoneNumbers:[{value:"+39 333…",type:"mobile"}]`, `organizations:[{name:"Acme",title:"CTO"}]` → `importContact` called with those extras; flag unset → listContacts called without syncToken.
- [ ] **Step 2:** FAIL. **Step 3:** Implement (extras go through `saveExtractedProfile` with `sigHash = null`, so manual stays protected). **Step 4:** PASS. **Step 5:** Commit.

### Task 8: Header component

**Files:**
- Create: `src/components/email/contactSidebar/ContactHeader.tsx`, `src/components/email/contactSidebar/PhonePopover.tsx`, `src/components/email/contactSidebar/ContactHeader.test.tsx`

**Interfaces:**
- Consumes: `ContactProfile`, `saveManualProfileField`, `titleCaseName`.
- Produces: `ContactHeader(props: { email: string; fallbackName: string | null; profile: ContactProfile | null; avatarUrl: string | null; authResults: string | null; isVip: boolean; hasContactRow: boolean; stats: ContactStats | null; onToggleVip(): void; onCompose(): void; onAddContact(): void; onProfileSaved(p: ContactProfile): void })`.
- Behaviour: name shown = manual display_name as typed, else `titleCaseName(profile.displayName ?? fallbackName ?? local-part)`; role/company line = `[jobTitle, company].filter(Boolean).join(" · ")`, element absent when empty; pencil button opens three inputs (name/role/company), Enter saves each changed field via `saveManualProfileField`, Esc cancels; buttons Send, Copy (1.5 s check), VIP, Phone (disabled + `noPhones` title when empty). `PhonePopover`: lists numbers with type label, click copies, "Add number" input saves full list as manual. Metrics block moved here unchanged.

- [ ] **Step 1: Tests** — no role/company → no element with `data-testid="contact-role-company"`; `{jobTitle:"CTO", company:"Acme"}` → text `CTO · Acme`; `displayName:"MARIO ROSSI"` → `Mario Rossi`; phone button disabled with empty phones; editing company + Enter calls `saveManualProfileField(email,"company","Acme")`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit.

### Task 9: Bottom cards accordion

**Files:**
- Create: `src/components/email/contactSidebar/ContactCards.tsx`, `src/components/email/contactSidebar/ContactCards.test.tsx`

**Interfaces:**
- Produces: `type ContactCardId = "notes" | "threads" | "domain" | "files"`; `ContactCards(props: { email: string; domain: string | null; hasContactRow: boolean; notes: string; onNotesChange(v: string): void; onNotesBlur(): void; threads: {thread_id; subject; last_message_at}[]; onThreadClick(id: string): void; colleagues: SameDomainContact[]; onSelectColleague(c: SameDomainContact): void; attachments: ContactAttachment[]; onSearchAttachments(q: string): Promise<ContactAttachment[]>; onPreviewAttachment(a: ContactAttachment): void })`.
- Layout: returns a fragment-like column: spacer `flex-1` only when nothing is open; headers `shrink-0`; open body `flex-1 min-h-[11rem] overflow-y-auto` (≈4 rows; Notes uses same min). Order Notes, Conversations, Others at @domain, Files. One open; clicking open header closes. Persist `contact_sidebar_open_card` (`notes|threads|domain|files|none`, default `threads`) via `getSetting`/`setSetting`.
- Notes hidden when `!hasContactRow`; domain card hidden when `!domain` or no colleagues; empty threads/files bodies show `t("email.contactSidebar.nothingYet")`.
- Domain search: client-side filter on name/email. Files search: input debounced 200 ms → `onSearchAttachments`; empty query restores the 20 recent.

- [ ] **Step 1: Tests** — default open = threads; clicking Files opens Files and closes Threads; open body has classes `flex-1`, `min-h-[11rem]`, `overflow-y-auto` (Review Focus 3); clicking open header → none and spacer present; domain search filters `"ann"` to Anna only; files search calls `onSearchAttachments("pdf")` once after 200 ms (fake timers); setting persisted.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit.

### Task 10: Wire up `ContactSidebar` + i18n

**Files:**
- Modify: `src/components/email/ContactSidebar.tsx`, `src/components/email/ContactSidebar.test.tsx`, `public/locale/en-US.json`, `public/locale/it-IT.json`

**Interfaces:**
- Consumes: everything above; `useUIStore.getState().openContactSidebar(email, name)` for colleague click; `openAttachmentPreviewWindow` with in-page fallback (load the `DbAttachment` by id, same pattern as `AttachmentList.tsx:65`).
- Root: `w-72 h-full flex flex-col overflow-y-auto shrink-0 … ${CARD_SURFACE}` (keep existing classes); header `shrink-0`; then `ContactCards`.
- On mount/email change: load as today, then `refreshContactProfile(email, name)` in background and update profile when it resolves (ignore if email changed — keep the `cancelled` guard).
- New keys (both locales): `phone`, `noPhones`, `addPhone`, `phoneCopied`, `editProfile`, `company`, `jobTitle`, `phoneTypes.mobile|work|other`, `nothingYet`, `searchColleagues`, `searchFiles`, `conversationsCount`; reuse existing `notes`, `recentConversations`, `othersAt`, `sharedFiles`.

- [ ] **Step 1:** Update existing sidebar tests for the new structure; add: colleague click calls `openContactSidebar`; `refreshContactProfile` result shows `CTO · Acme`; root still has `overflow-y-auto` and not `cards:overflow-hidden`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement + locale keys. **Step 4:** `npx vitest run src/components/email src/services/contacts src/services/db src/utils/titleCaseName.test.ts` → PASS; `npx tsc --noEmit` → no errors; check both locale files have identical key sets under `email.contactSidebar` (`node -e` diff of flattened keys).
- [ ] **Step 5:** Commit.

### Task 11: Docs

- [ ] Run `/document-feature` (help content + CLAUDE.md/docs counts: migration 77, new table) — only with the user's OK, per their no-unrequested-changes preference.
