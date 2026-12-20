# Commitment Extraction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Melo turns commitments and promises found in new sent/received mail into thread-linked tasks (badge `auto`), updates them on a postponement and flags them "forse completata", without duplicates and without inventing anything.

**Architecture:** A main-window background checker (60 s) does two passes. It **scans** messages dated after the activation watermark that it has not seen yet, runs a free local prefilter on their new text (quotes, forwards and signatures removed), and records each one in `commitment_scan_queue` (`pending` / `skipped` / `duplicate`). It then **processes** a few `pending` rows: one AI call per message on the `live` lane, code-side validation of the verbatim evidence, and the effects on `tasks`. It is provider-agnostic: nothing is hooked into the Gmail/IMAP sync code.

**Tech Stack:** TypeScript, React 19, Zustand, Tauri SQL plugin (SQLite), Vitest + jsdom.

**Spec:** `docs/superpowers/specs/2026-12-20-commitment-extraction-design.md`

## Global Constraints

- Direction is decided by WHO must act, never by the mail's direction: `outgoing` = the user must act (their promise, or a request made to them); `incoming` = someone else must act (a promise made to the user, or a request the user made).
- Only the new text of ONE message reaches the model: never the thread, never quotes/forwards/signatures.
- Each message is analysed at most once, keyed by the normalised RFC Message-ID (fallback: local id).
- Every result carries `evidence` copied verbatim; an item whose evidence is not found in the new text is discarded.
- No fallback task, ever. An empty array is the normal answer.
- Auto tasks: `priority 'none'`, `source 'auto'`, linked to the thread. No date → `due_date NULL`.
- Never auto-complete: "maybe done" is a suggestion only.
- Settings: `ai_commitment_extraction` (global switch, default OFF; `"true"` = on), `tasks_show_auto` (default shown; `"false"` = hidden).
- Per account: `accounts.commitment_enabled_at` (ms; NULL = account excluded). It is the per-account "new mail" watermark. The first time the global switch is turned on, every existing account with NULL gets `now`; accounts added later stay NULL until ticked.
- AI lane `priority: "live"`, `reasoningBudget: 0`; `AiError` code `RATE_LIMITED` → the row stays `pending` without spending an attempt.
- `messages.date` is seconds on IMAP and milliseconds on Gmail: always normalise (`d < 1e12 ? d * 1000 : d`).
- Every visible string goes into both `public/locale/en-US.json` and `it-IT.json`. Never hand-write `red-*`. Cards style only via `cards:`.
- The user commits only on explicit request: the "Checkpoint" steps run the tests and do **not** commit.

## Review Focus

1. **The same mail reaches the DB twice** (a Sent copy plus a copy in another folder, or a DavMail UID renumber): one task, not two. The test lives in Task 4 (`duplicate` by message_key).
2. **An Outlook/DavMail reply with the "Da: … Inviato: …" header and the whole old thread below it**: only the text above it is analysed. The test lives in Task 2 (fixture).
3. **The provider is paused for 429 for an hour**: the messages wait and are analysed afterwards, and none is marked `failed`. The test lives in Task 5.
4. **A postponement of a task the user deleted 10 days ago** (already purged from the bin): it does not come back. The tests live in Task 1 (tombstone written by the purge) and Task 5 (tombstone passed as `scartata`).
5. **An IMAP message whose body is not downloaded yet**: it is not marked `skipped` for good; it is retried for 24 h. The test lives in Task 4.

---

### Task 1: Schema, task columns, tombstones

**Files:**
- Modify: `src/services/db/migrations/imap.ts` (append version 83)
- Create: `src/services/db/commitmentQueue.ts`
- Modify: `src/services/db/tasks.ts`, `src/services/db/accounts.ts`
- Test: `src/services/db/commitmentQueue.test.ts`, `src/services/db/tasks.test.ts`, `src/services/db/accounts.test.ts`

**Interfaces:**
- Produces (migration 83):
  - `commitment_scan_queue(account_id TEXT, message_id TEXT, message_key TEXT, thread_id TEXT, status TEXT, attempts INTEGER DEFAULT 0, last_error TEXT, created_at INTEGER DEFAULT (unixepoch()), processed_at INTEGER, PRIMARY KEY(account_id, message_id))`, plus `CREATE INDEX idx_cq_key ON commitment_scan_queue(account_id, message_key)` and `CREATE INDEX idx_cq_status ON commitment_scan_queue(status, created_at)`.
  - `auto_task_tombstones(id TEXT PRIMARY KEY, account_id TEXT, thread_id TEXT, thread_account_id TEXT, direction TEXT, title TEXT, evidence TEXT, deleted_at INTEGER)`, plus an index on `(thread_account_id, thread_id)`.
  - New `accounts` column: `commitment_enabled_at INTEGER` (NULL default).
  - New `tasks` columns: `source TEXT NOT NULL DEFAULT 'manual'`, `source_message_key TEXT`, `evidence TEXT`, `done_hint_text TEXT`, `done_hint_from TEXT`, `done_hint_at INTEGER`, `done_hint_message_key TEXT`.
- Produces (`commitmentQueue.ts`):
  - `type ScanStatus = "pending" | "done" | "skipped" | "duplicate" | "failed"`
  - `recordScan(row: { accountId: string; messageId: string; messageKey: string; threadId: string; status: ScanStatus }): Promise<void>` (INSERT OR IGNORE)
  - `isKeyClaimed(accountId: string, messageKey: string): Promise<boolean>` (true when a row with that key exists and its status is not `skipped`)
  - `getUnseenMessageIds(accountId: string, sinceMs: number, limit: number): Promise<string[]>`: messages with `is_draft = 0` and normalised date ≥ `sinceMs` that have no queue row. Use `(date >= $ms OR (date >= $s AND date < 1000000000000))` so `idx_messages_date` is used.
  - `getPendingScans(limit: number): Promise<QueueRow[]>` (oldest first), `markScan(accountId, messageId, status: ScanStatus, error?: string): Promise<void>`, `bumpAttempt(accountId, messageId, error: string): Promise<number>` (returns the new attempts value), `purgeOldScans(days = 90): Promise<void>`
- Produces (`accounts.ts`): `getCommitmentAccounts(): Promise<{ id: string; enabledAt: number }[]>` (only non-NULL), `setAccountCommitmentEnabled(accountId: string, enabled: boolean): Promise<void>` (on → `Date.now()` only if currently NULL; off → NULL), `enableCommitmentsForAllAccounts(): Promise<void>` (sets `now` where NULL).
- Produces (`tasks.ts`): `DbTask` gains the 7 columns. `insertTask` accepts `source?`, `sourceMessageKey?`, `evidence?`. New functions:
  - `getAutoTasksForThread(threadAccountId: string, threadId: string): Promise<AutoTaskContext[]>`: open + soft-deleted auto tasks + tombstones. `AutoTaskContext = { ref: number; taskId: string | null; direction: TaskDirection; title: string; due: number | null; evidence: string | null; state: "open" | "discarded" }`. `ref` is 1-based in the order returned. Completed tasks are excluded.
  - `setDoneHint(id: string, hint: { text: string; from: string; at: number; messageKey: string } | null): Promise<void>`
  - `rescheduleAutoTask(id: string, dueDate: number | null, note: string): Promise<void>` (sets `due_date` and appends `"\n\n" + note` to the description)
- `purgeOldDeletedTasks` and `hardDeleteTask` copy the `source = 'auto'` rows into `auto_task_tombstones` before the DELETE. `purgeOldScans` also removes tombstones older than 180 days.

- [ ] **Step 1: Write the failing tests**
  - `commitmentQueue.test.ts` (mock `getDb` with the pattern already used in `draftKillList.test.ts`):
    - `recordScan` with the same PK twice → one row.
    - `isKeyClaimed`: a `skipped` row → false; a `pending`/`done` row → true.
    - `getUnseenMessageIds` builds SQL that contains both date bounds and `NOT EXISTS (… commitment_scan_queue …)`.
  - `tasks.test.ts`:
    - `purgeOldDeletedTasks` runs `INSERT INTO auto_task_tombstones … WHERE source = 'auto'` before its DELETE.
    - `getAutoTasksForThread` returns refs 1..n, with `state: "discarded"` for soft-deleted tasks and tombstones.
    - `rescheduleAutoTask` appends the note and does not overwrite it.
  - `accounts.test.ts`: `setAccountCommitmentEnabled(id, true)` never moves an existing watermark (SQL guarded by `commitment_enabled_at IS NULL`); `false` sets NULL.
- [ ] **Step 2: Run** `npx vitest run src/services/db/commitmentQueue.test.ts src/services/db/tasks.test.ts`. Expected: FAIL (module/functions missing).
- [ ] **Step 3: Implement** migration 83 (description: why the queue exists and why tombstones exist), `commitmentQueue.ts`, and the `tasks.ts` changes.
- [ ] **Step 4: Run** the same tests plus `npx vitest run src/services/db/migrations.test.ts`. Expected: PASS.
- [ ] **Step 5: Checkpoint.** `npx tsc --noEmit` is clean. No commit.

### Task 2: New-text extraction (quotes, forwards, signatures)

**Files:**
- Create: `src/services/commitments/newText.ts`
- Test: `src/services/commitments/newText.test.ts`

**Interfaces:**
- Consumes: `transformHtml`, `transformPlainText` from `src/utils/forwardedMessage.ts`.
- Produces: `extractNewText(msg: { body_html: string | null; body_text: string | null }, maxChars = 4000): string | null`. It returns `null` when there is no body at all, `""` when nothing is left after cleaning, and otherwise the normalised text (spaces collapsed, at most `maxChars`).

Approach: run `transformHtml(body_html)` (or `transformPlainText(body_text)` when there is no HTML), parse it with `DOMParser`, and remove `.q-quote, .q-tgl, .fw-blk, blockquote, .gmail_quote, .gmail_signature, .moz-signature, .melo-signature, [class*="signature" i]`. Take `textContent`, cut at the first line that is exactly `--` or `-- `, then drop lines that start with `>`.

- [ ] **Step 1: Write the failing tests**:
  - A Gmail reply ("Va bene, te lo mando entro venerdì" + `<div class="gmail_quote">` with an old promise) → contains "entro venerdì" and NOT the quoted text.
  - An Outlook/DavMail reply: the new text, then a `<div style="border-top:solid #E1E1E1 1.0pt">` with `<b>Da:</b> Rossi<br><b>Inviato:</b> …<br><b>Oggetto:</b> …` and the old thread → only the new text.
  - A plain-text reply with `> ` lines and `Il giorno … ha scritto:` → only the new text.
  - A forward with "---------- Messaggio inoltrato ----------" → only the text above it.
  - A signature after `-- ` → removed.
  - Both bodies null → `null`; only a quote → `""`.
- [ ] **Step 2: Run** `npx vitest run src/services/commitments/newText.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `extractNewText`.
- [ ] **Step 4: Run** the same command. Expected: PASS. If an Outlook fixture fails because `transformHtml` does not box it, fix the case in `extractNewText`, not in `forwardedMessage.ts` (that file also drives rendering).
- [ ] **Step 5: Checkpoint.** No commit.

### Task 3: Local prefilter and user identity

**Files:**
- Create: `src/services/commitments/prefilter.ts`
- Create: `src/services/ai/userIdentity.ts` (move `getUserAddresses` out of `aiService.ts`, which then imports it)
- Test: `src/services/commitments/prefilter.test.ts`

**Interfaces:**
- Produces: `getUserAddresses(accountId: string): Promise<Set<string>>`, exported from `userIdentity.ts` with the same behaviour as today. The existing `aiService.test.ts` keeps passing because it mocks the same db modules.
- Produces: `passesPrefilter(input: { newText: string; fromAddress: string | null; toAddresses: string | null; isFromUser: boolean; userAddresses: Set<string>; hasListUnsubscribe: boolean; category: string | null; inSpamOrTrash: boolean }): boolean`
  - false if `inSpamOrTrash`; or if `hasListUnsubscribe`; or if `category` is one of `Promotions`, `Newsletters`, `Social`, `Updates`;
  - for a received mail: false if no user address appears in `toAddresses` (the user is in CC only, or not addressed at all);
  - true only if `newText` matches `COMMITMENT_HINT_RE`, a single case-insensitive IT+EN regex exported for tests. It must at least match: `entro`, `domani`, `dopodomani`, `oggi`, the weekdays lunedì…domenica (with and without the accent), `settimana prossima`, `prossima settimana`, `fine mese`, dates `\d{1,2}[/.-]\d{1,2}`, `ti (mando|invio|giro|faccio sapere)`, `vi (mando|invio|faccio sapere)`, `aspetto`, `attendo`, `mi (mandi|invii|giri)`, `puoi|potresti|riesci a`, `by (monday|…|friday|tomorrow|eod|end of)`, `tomorrow`, `next week`, `i'll (send|get back|let you know)`, `could you|can you|please send`.
- [ ] **Step 1: Write the failing tests**:
  - Each of the 4 spec examples passes.
  - "Grazie, ricevuto" fails.
  - A newsletter (`hasListUnsubscribe`) with "entro domani" fails.
  - A received mail with the user only in CC fails.
  - A sent mail (`isFromUser`) passes without the To check.
  - Category `Promotions` fails.
- [ ] **Step 2: Run** `npx vitest run src/services/commitments/prefilter.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** both files and switch `aiService.ts` to the import.
- [ ] **Step 4: Run** `npx vitest run src/services/commitments/ src/services/ai/aiService.test.ts`. Expected: PASS.
- [ ] **Step 5: Checkpoint.** No commit.

### Task 4: Scanner (scan pass)

**Files:**
- Create: `src/services/commitments/scanner.ts`
- Test: `src/services/commitments/scanner.test.ts`

**Interfaces:**
- Consumes: Task 1 (`getUnseenMessageIds`, `recordScan`, `isKeyClaimed`), Task 2 (`extractNewText`), Task 3 (`passesPrefilter`, `getUserAddresses`).
- Produces: `scanNewMessages(nowMs = Date.now()): Promise<{ queued: number; skipped: number }>`
  - Exits at once if `ai_commitment_extraction !== "true"`.
  - Loops over `getCommitmentAccounts()` only, `getUnseenMessageIds(accountId, enabledAt, 50)` with each account's own watermark, then reads per message: `from_address, to_addresses, body_html, body_text, list_unsubscribe, message_id_header, thread_id, is_trashed`, plus the thread's SPAM label and its `thread_categories.category`.
  - `normalizeMessageKey(header: string | null, localId: string): string` (exported): strips `<>`, trims, lowercases; falls back to `localId`.
  - Body `null` and the message is less than 24 h old → no row (it will be retried). After 24 h → `skipped`.
  - Prefilter false → `skipped`.
  - Prefilter true and `isKeyClaimed` → `duplicate`; otherwise → `pending`.
- [ ] **Step 1: Write the failing tests** (mock db modules and `getSetting`):
  - toggle off → nothing read;
  - an account not in `getCommitmentAccounts()` → none of its messages read;
  - two accounts with different watermarks → each queried with its own;
  - a promise message → `pending`;
  - a second message with the same Message-ID and a different local id → `duplicate`;
  - body null at 1 h → no row; at 25 h → `skipped`;
  - `normalizeMessageKey("<Abc@X.it>", "m1")` → `"abc@x.it"`; `normalizeMessageKey(null, "m1")` → `"m1"`.
- [ ] **Step 2: Run** `npx vitest run src/services/commitments/scanner.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `scanner.ts`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Checkpoint.** No commit.

### Task 5: Prompt, AI call, validation, effects (processing pass)

**Files:**
- Modify: `src/services/ai/prompts.ts` (add `COMMITMENT_EXTRACT_PROMPT`)
- Modify: `src/services/ai/aiService.ts` (add `extractCommitmentsFromMessage`)
- Create: `src/services/commitments/processor.ts`
- Create: `src/services/commitments/validate.ts`
- Test: `src/services/commitments/validate.test.ts`, `src/services/commitments/processor.test.ts`, `src/services/ai/aiService.test.ts` (new describe)

**Interfaces:**
- Produces (`aiService.ts`): `extractCommitmentsFromMessage(input: { newText: string; from: string; to: string; messageDateIso: string; messageWeekday: string; isFromUser: boolean; userAddresses: string[]; context: AutoTaskContext[] }): Promise<string>`. It uses `callAi(prompt, content, { priority: "live", reasoningBudget: 0, skipLanguage: true })` and appends `ai_language` the same way `extractTaskFromThread` does. `content` = `<email_content>From/To/Date/Author + new text</email_content>` followed by `<open_tasks>` with one line per context entry: `#ref · direction · title · due YYYY-MM-DD|none · «evidence» · open|discarded`.
- Prompt content: everything in spec §5. Relative dates are resolved against MESSAGE_DATE (not today). The direction rule and the 4 examples are copied from `EXTRACT_TASK_PROMPT`. Output is a JSON array only: `[{"action":"new|reschedule|maybe_done","ref":n|null,"direction":"outgoing|incoming","title":"…","evidence":"…","due":"YYYY-MM-DD"|null}]`. `[]` is the normal answer. No task that restates a `discarded` one. The title must say what and who.
- Produces (`validate.ts`):
  - `type CommitmentItem = { action: "new" | "reschedule" | "maybe_done"; ref: number | null; direction: TaskDirection; title: string; evidence: string; due: number | null }`
  - `parseCommitments(raw: string, newText: string, context: AutoTaskContext[]): CommitmentItem[]`. It discards an item when:
    - the evidence is not a substring of `newText`. Normalise both sides: lowercase, collapse whitespace, map typographic quotes and apostrophes `’‘“”«»` to `'`/`"`, and strip a trailing `.`;
    - the action or direction is invalid, or the title is empty;
    - it is a `reschedule`/`maybe_done` whose `ref` is missing or not in the context;
    - its `ref` points to a `discarded` entry.
  - `due` is read through `resolveCommitmentDue(raw: unknown): number | null`, exported: `YYYY-MM-DD` → 23:59:59 local in seconds; anything else → `null`.
  - A response with no JSON → `[]`. That does not throw: an unparseable answer is not a retry reason.
- Produces (`processor.ts`): `processPendingCommitments(maxCalls = 5): Promise<void>`. It considers only `pending` rows whose account is in `getCommitmentAccounts()` (the others stay pending and resume when re-ticked). For each such row:
  - load the message, rebuild the new text (Task 2) and the context (`getAutoTasksForThread`), call the AI, then `parseCommitments`;
  - `new` → `insertTask({ accountId, title, description: «evidence» — from, date, priority: "none", direction, dueDate, threadId, threadAccountId, source: "auto", sourceMessageKey, evidence })`;
  - `reschedule` → `rescheduleAutoTask(taskId, due, "Rinviata dal X al Y: «evidence» — from, date")`. This note is stored data, so it goes through `t("tasks.auto.rescheduledNote", …)` in both locales;
  - `maybe_done` → `setDoneHint(taskId, { text: evidence, from, at, messageKey })`;
  - then `markScan(…, "done")` and fire `melo-sync-done` if anything changed.
  - Error handling: `toAiError(err).code === "RATE_LIMITED"` → stop the batch and leave the row `pending`. Any other error → `bumpAttempt`; at 3 attempts → `failed` and a `console.warn` (it reaches the file log). The message has disappeared → `skipped`.
- [ ] **Step 1: Write the failing tests**:
  - `validate.test.ts`:
    - an evidence with different apostrophes/spaces → kept;
    - an invented evidence → discarded;
    - a `reschedule` with ref 9 when the context has 2 entries → discarded;
    - a ref to a `discarded` entry → discarded;
    - `"due": "2027-01-15"` → that day at 23:59:59; `"due": "ASAP"` → null;
    - plain text with no JSON → `[]`.
  - `aiService.test.ts`:
    - the prompt contains MESSAGE_DATE already resolved, `WHO must do the work`, and the user's addresses;
    - the content contains `<open_tasks>` with `#1 · … · discarded`;
    - the call uses `priority: "live"`.
  - `processor.test.ts`:
    - `new` → `insertTask` with `source: "auto"`, `priority: "none"`, `dueDate: null` when there is no date;
    - `reschedule` → `rescheduleAutoTask`, and no `insertTask`;
    - RATE_LIMITED → no `bumpAttempt`, row still pending, batch stopped;
    - the 3rd generic error → `failed`;
    - an answer of `[]` → `done` with no task;
    - a pending row of an un-ticked account → not processed, still pending.
- [ ] **Step 2: Run** `npx vitest run src/services/commitments/ src/services/ai/aiService.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the prompt, `extractCommitmentsFromMessage`, `validate.ts` and `processor.ts`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Checkpoint.** No commit.

### Task 6: Checker, start-up, AI settings toggle

**Files:**
- Create: `src/services/commitments/commitmentChecker.ts`
- Modify: `src/App.tsx` (start/stop next to `startFollowUpChecker`, main window only)
- Modify: `src/components/settings/tabs/AITab.tsx`
- Modify: `public/locale/en-US.json`, `public/locale/it-IT.json` (`settings.ai.commitmentExtraction`, `settings.ai.commitmentExtractionDesc`)
- Test: `src/services/commitments/commitmentChecker.test.ts`

**Interfaces:**
- Consumes: `scanNewMessages` (Task 4), `processPendingCommitments` (Task 5), `purgeOldScans` (Task 1).
- Produces: `startCommitmentChecker`, `stopCommitmentChecker`, built with `createBackgroundChecker("Commitments", runCommitmentCycle, 60_000)`. `runCommitmentCycle(): Promise<void>` runs: `ai_commitment_extraction !== "true"` or `isAiAvailable()` false → return (pending rows stay untouched while it is off); then `scanNewMessages()`, then `processPendingCommitments()`, and `purgeOldScans()` at most once a day (setting `commitment_scan_last_purge`).
- Toggle: a `ToggleRow` in AITab, in the same section as `ai_auto_summarize`. Turning it ON writes `ai_commitment_extraction = "true"` and, only the first time (setting `commitment_extraction_initialized` absent), calls `enableCommitmentsForAllAccounts()` and writes that setting; turning it OFF writes only `"false"`. Below it, visible only while ON: "Account analizzati" with one checkbox per account (`getAllAccounts`, checked = `commitment_enabled_at` not NULL) calling `setAccountCommitmentEnabled`, same layout as the per-account RAG list in `IntelligenceTab.tsx`. Locale keys `settings.ai.commitmentAccounts` = «Account analizzati» / «Analysed accounts». Copy: IT «Rileva impegni e promesse nelle mail nuove» / «Crea attività automatiche (badge auto) dalle promesse e richieste con una scadenza nelle mail inviate e ricevute da quando lo attivi. Analizza solo il testo nuovo di ogni mail.» EN «Detect commitments in new mail» / «Creates automatic tasks (auto badge) from promises and requests with a deadline in mail sent and received from now on. Only each mail's new text is analysed.»
- [ ] **Step 1: Write the failing test**:
  - `runCommitmentCycle` with AI unavailable → neither scan nor process is called;
  - toggle off → neither scan nor process is called;
  - with AI available → scan, then process, in that order.
- [ ] **Step 2: Run** `npx vitest run src/services/commitments/commitmentChecker.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the checker, the App.tsx start/stop, the toggle and the locales.
- [ ] **Step 4: Run** `npx vitest run src/services/commitments/ src/components/settings/` and `npx tsc --noEmit`. Expected: PASS and clean.
- [ ] **Step 5: Checkpoint.** No commit.

### Task 7: Task UI: auto badge, "forse completata" row, toggle and filter

**Files:**
- Modify: `src/components/tasks/TaskItem.tsx`
- Modify: `src/components/tasks/TasksPage.tsx`
- Modify: `src/stores/taskStore.ts`
- Modify: `public/locale/en-US.json`, `public/locale/it-IT.json`
- Test: `src/components/tasks/TaskItem.test.tsx`, `src/stores/taskStore.test.ts` (create it if missing)

**Interfaces:**
- Consumes: the `DbTask` columns (Task 1), `setDoneHint` and `completeTask`.
- Produces:
  - `TaskFilterStatus` gains `"to_confirm"`: tasks with `done_hint_text IS NOT NULL` and not completed.
  - `taskStore` gains `showAutoTasks: boolean` and `setShowAutoTasks(v: boolean)`. It is read from `tasks_show_auto` when TasksPage mounts and persisted on change.
  - `TaskItem` gains the prop `onDismissDoneHint?: (id: string) => void`.
- UI:
  - **Badge**: a small `auto` pill next to the title when `task.source === "auto"`, in the neutral `text-text-tertiary`/`bg-bg-tertiary` tokens. Tooltip `tasks.auto.badgeTooltip` = the evidence.
  - **Maybe-done row**: shown when `done_hint_text` is set and the task is not completed. It reads `✓? {t("tasks.auto.maybeDone")}: «text»`, then `from · date`, and two buttons: `tasks.auto.complete` (calls `onToggleComplete(id, true)`, then clears the hint) and `tasks.auto.notYet` (`onDismissDoneHint`). Use accent/neutral colours, never danger.
  - **TasksPage**: a "Mostra attività automatiche" switch in the filter bar and a "Da confermare" option in the status filter. When `showAutoTasks === false`, `filteredTasks` removes the `source === "auto"` tasks. The "Da confermare" filter ignores the switch, otherwise it would always look empty.
  - **Locales (IT / EN)**:
    - `tasks.auto.badge` = "auto"/"auto"
    - `tasks.auto.badgeTooltip` = "Creata automaticamente da: «{evidence}»"/"Created automatically from: «{evidence}»"
    - `tasks.auto.maybeDone` = "Forse completata"/"Maybe done"
    - `tasks.auto.complete` = "Completa"/"Complete"
    - `tasks.auto.notYet` = "Non ancora"/"Not yet"
    - `tasks.auto.showAuto` = "Mostra attività automatiche"/"Show automatic tasks"
    - `tasks.filters.toConfirm` = "Da confermare"/"To confirm" (use the key path TasksPage already uses for the other status filters)
    - `tasks.auto.rescheduledNote` = "Rinviata dal {from} al {to}: «{evidence}» — {sender}, {date}"/"Postponed from {from} to {to}: «{evidence}» — {sender}, {date}"
- [ ] **Step 1: Write the failing tests**:
  - `TaskItem.test.tsx`:
    - an `auto` task shows the badge, a `manual` one does not;
    - with `done_hint_text` the row and both buttons are shown;
    - "Non ancora" calls `onDismissDoneHint`;
    - "Completa" calls `onToggleComplete(id, true)`.
  - `taskStore.test.ts`: `setShowAutoTasks(false)` updates the state.
- [ ] **Step 2: Run** `npx vitest run src/components/tasks/TaskItem.test.tsx src/stores/`. Expected: FAIL.
- [ ] **Step 3: Implement** the UI, the store and the locales.
- [ ] **Step 4: Run** `npm run test` and `npx tsc --noEmit`. Expected: everything PASSES (including `semanticColors.test.ts` and the locale tests).
- [ ] **Step 5: Checkpoint.** No commit.

### Task 8: Help and documentation

**Files:** what `/document-feature` touches (`src/constants/helpContent.ts`, `docs/`, CLAUDE.md, both locales if the help is localised).

- [ ] **Step 1:** Run the `document-feature` skill for "Rilevamento automatico di impegni e promesse". Cover where to turn it on, what gets analysed (only new mail, only the new text), the auto badge, "forse completata", the switch and the filter. CLAUDE.md gets one gotcha line for each of these: the queue keyed by Message-ID; evidence validated in code; the tombstones; the lack of sync hooks (the scanner reads `messages` from the watermark).
- [ ] **Step 2:** `npm run test`. Expected: PASS.
- [ ] **Step 3: Checkpoint.** No commit; report to the user.
