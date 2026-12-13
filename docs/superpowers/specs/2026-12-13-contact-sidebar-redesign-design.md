# Contact sidebar redesign — design

Date: 2026-12-13
Component: `src/components/email/ContactSidebar.tsx` (+ `src/services/db/contacts.ts`)

## Intent

The contact sidebar should tell the user at a glance *who* the person is
(name, company, role, phone) without typing anything — the data is filled in
automatically — and give access to that person's "archive" (notes,
conversations, colleagues, files) without scrolling the whole panel.

## Goals

1. **Identity header**: avatar, `Nome Cognome`, `Ruolo · Società`, email.
   Filled automatically (Google Contacts, signature parsing, AI); every field
   editable by hand.
2. **Actions**: Send mail, Copy mail, VIP, Phone (popup listing numbers).
3. **Metrics** under the actions (as today).
4. **Four bottom cards** — Notes, Recent conversations, Others at @domain,
   Shared files — accordion anchored to the bottom, one open at a time; the
   open card fills the remaining height and scrolls internally.

## Non-goals

- No contact extraction triggered from Settings → People / ContactEditor
  (that list is unchanged by this work).
- No new attachment preview mechanism (reuse the existing one).
- No editing of phones beyond add/edit/remove in the header popup.

## Anti-goals (failure even if it "works")

- Empty placeholders: if role/company are unknown **nothing** is shown (no
  "—", no empty line). They appear only once extracted or added by hand.
- AI overwriting what the user typed.
- The sidebar burning AI quota: extraction must never compete with
  urgency/categorisation (Groq/NVIDIA rate limits, see CLAUDE.md).
- Classic UI style changing beyond this panel; cards style only via `cards:`.

## Header & data

### Fields

New columns on `contacts` (new migration, next free version after 76):

| column | type | notes |
|---|---|---|
| `company` | TEXT | |
| `job_title` | TEXT | |
| `phones` | TEXT | JSON `[{ "value": "+39 …", "type": mobile/work/other/null, "source": google/signature/manual }]` |
| `manual_fields` | TEXT | JSON array of field names the user edited: subset of `display_name`,`company`,`job_title`,`phones` |
| `extracted_sig_hash` | TEXT | hash of the signature block last sent to extraction |
| `extracted_at` | INTEGER | |

### Name casing

Displayed name is always Title Case — first letter of each word upper, rest
lower: `MARIO ROSSI` / `mario rossi` → `Mario Rossi`. Applies to
apostrophe/hyphen parts too (`D'Angelo`, `Anna-Maria`). Particles are
capitalised as well (`De`, `Van`). Implemented as a pure util
(`utils/titleCaseName.ts`) applied **at display time** to the extracted /
header name; a name typed by hand (`manual_fields` contains `display_name`)
is shown exactly as typed.

### Sources and precedence (approach B — picked)

1. **Manual** — anything in `manual_fields` is never touched by automation.
2. **Google Contacts** — `phoneNumbers` (already requested by
   `listContacts`/`getContact`, currently discarded) are stored with
   `source:"google"`. Also request `organizations` in `personFields` to fill
   company/job title. `importContact` gains an optional extras argument.
   Because Google sync is incremental (syncToken), one full resync is needed
   once to backfill phones/orgs for already-imported contacts: gate it with a
   settings flag (`google_contacts_extras_backfill_done_<accountId>`).
3. **Signature parsing (deterministic)** — take the latest 3 non-draft,
   non-spam messages *from* the contact, strip quoted parts, take the trailing
   block (last ~15 lines before quote/end). Regex-extract phone numbers
   (international/IT formats, label words tel/cell/mobile/phone/fax → type;
   fax numbers are dropped). Runs locally, instant, offline.
4. **AI** — only for `company` and `job_title` (and name if header gives
   only an email local-part), one call per contact, `priority: "auto"`
   (refused without network while paused, never queued), via
   `getActiveProvider()` — never a raw SDK. Input = the signature block only.
   Output strict JSON `{ "company": string|null, "job_title": string|null }`;
   nulls mean "not present" and leave the field empty. Not cached in
   `ai_cache` — the contact row *is* the cache.

### When extraction runs

On sidebar open, after the row is loaded:
- compute the signature block + its hash;
- if `extracted_sig_hash` equals it → nothing to do;
- else run regex phones (merge: keep `google`/`manual` entries, replace
  `signature` entries) and, unless both company and job_title are manual,
  the AI call; store results + hash + `extracted_at`.
A signature change (new role) therefore refreshes non-manual fields.
Contacts not in the `contacts` table: create the row (upsert) before
storing extracted data — today "Add to contacts" is explicit; we keep that
button but extracted fields need a row, so an implicit row is created with
`frequency` untouched. *(builder call: confirm no side effect on autocomplete
ranking — `searchContacts` orders by frequency, a new row with default 1 is
acceptable.)*

### Header UI

```
      (avatar)
    Mario Rossi  [auth badge]
 Direttore acquisti · Acme       ← only parts present; line absent if both empty
   mario@acme.it
 [Send] [Copy] [VIP★] [Phone☎]
 ✉ 124 · first 2023 · last 2d    ← metrics as today
```

- Name, role, company: click to edit inline (Enter saves, Esc cancels).
  Saving adds the field to `manual_fields`. Clearing a manual field to empty
  keeps it manual (user said "nothing here").
- When role/company are empty, editing is reachable from a small "edit"
  affordance (pencil) next to the name — opens the three inputs.
- Phone button: disabled (dimmed, tooltip "No numbers") when `phones` empty.
  Popup lists numbers with type label; click a number copies it (check
  feedback). Popup has "Add number"; edits mark `phones` manual.
- The existing "Add to contacts" button stays for contacts with no row.

## Bottom cards

### Layout rule

Sidebar root: `h-full flex flex-col overflow-y-auto`.
- Header block: `shrink-0`.
- Spacer `flex-1` when no card is open (headers sit at the bottom).
- Four card headers, `shrink-0`, stacked at the bottom, order top→bottom:
  Notes, Recent conversations, Others at @domain, Shared files.
- The open card's body: `flex-1 min-h-[<4 rows>] overflow-y-auto`, placed
  directly under its header (so it expands upward, pushing the headers above
  it up). `min-h` = height of 4 list rows (or 4 text lines for Notes),
  expressed in rem so it follows font scale.
- If the window is too short, the min-height wins and the **whole sidebar**
  scrolls (root `overflow-y-auto`).
- One card open at a time; clicking the open header closes it; the last
  open card is remembered in `settings` (`contact_sidebar_open_card`,
  values `notes|threads|domain|files|none`). Default `threads`.
- Cards style: the CLAUDE.md `CARD_SURFACE` / `cards:` rule applies; the
  root currently uses `CARD_SURFACE` + `overflow-y-auto` — keep root
  scrolling working in cards mode.

### Card contents

- **Notes**: textarea filling the card body (no fixed rows), same debounced
  save as today. Shown only if a contact row exists (as today).
- **Recent conversations**: up to **20** threads where the contact is a
  participant — `from_address` OR in `to_addresses`/`cc_addresses` — newest
  first; click opens the thread (existing `handleThreadClick`). Header shows
  count. Served by the participants index below (user decision 2026-12-13).
- **Others at @domain**: **all** contacts at the domain (drop the limit of 5;
  public domains still excluded), ordered by frequency, with a search input
  at the top of the card body (filters by name/email, client-side). Click a
  colleague → switch the sidebar to that contact (builder call: if the
  sidebar's `email` is owned by a parent, expose an `onSelectContact`).
  Card hidden when domain is public or list empty.
- **Shared files**: list shows the **20** most recent non-inline attachments
  from the contact; a search input at the top queries **all** of the
  contact's attachments by filename (SQL `LIKE`, debounced 200 ms, limit 100).
  Rows need the attachment `id` so click opens the existing preview
  (`openAttachmentPreviewWindow`, in-page modal fallback).
- Empty cards (no items) are still listed with a muted "Nothing yet"
  body, except Notes-without-contact and domain-card rules above.
  *(builder call)*

## Participants index (user decision)

`to_addresses`/`cc_addresses` are free text, unindexed and absent from
`messages_fts`, so "threads where X is a participant" would be a full scan of
`messages` on every sidebar open. New table:

```sql
CREATE TABLE message_participants (
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id  TEXT NOT NULL,
  email      TEXT NOT NULL,          -- normalizeEmail()
  role       TEXT NOT NULL,          -- 'from'|'to'|'cc'
  date       INTEGER NOT NULL,
  PRIMARY KEY (account_id, message_id, email, role)
);
CREATE INDEX idx_participants_email_date ON message_participants(email, date DESC);
```

- Writers of `messages` are several (Rust `commands.rs` IMAP/Gmail sinks,
  JS `db/messages.ts`), and SQLite triggers can't parse address lists, so
  the index is filled by **one JS indexer** with a rowid cursor in
  `settings` (`participants_index_cursor`): reads messages with
  `rowid > cursor` in batches (selecting only `rowid, account_id, id,
  thread_id, from_address, to_addresses, cc_addresses, date` — all stored
  before the body columns), parses with `parseAddressList`, writes via
  `executeAtomicBatch`. Runs after each `melo-sync-done` and at startup.
- The first run is the backfill over all existing mail: **main window only**
  (`indexMaintenance`) with an atomic claim row in `settings`
  (`INSERT OR IGNORE`), batched and yielding, per the CLAUDE.md
  "runMigrations runs once per WINDOW" rule.
- Deleted messages: the thread query joins back to `threads`/`messages`, so
  orphan rows are harmless; the indexer prunes orphans opportunistically.
  Rows re-inserted with a new rowid (REPLACE) are simply re-indexed
  (`INSERT OR REPLACE` on the PK).
- Until the backfill finishes, the conversations card falls back to the
  current from-address query (indexed) so it is never empty or slow.

## i18n

All new strings (card titles, search placeholders, phone popup, "No
numbers", "Add number", edit labels, empty states) in **both**
`public/locale/en-US.json` and `it-IT.json` under `email.contactSidebar.*`.

## Approaches considered

1. **AI-only extraction** from the signature: best on messy signatures, but
   one AI call per contact competes with the rate-limited background lanes;
   fields lag by seconds.
2. **Deterministic first, AI only for company/role** *(picked)*: phones from
   Google + regex are instant and offline; AI runs once per contact and again
   only when the signature changes. More code, minimal quota.
3. **Deterministic only**: free, but company/role extraction from free-form
   signatures is unreliable — doesn't meet the goal.

Picked 2 because it keeps the feature from fighting the already-scarce AI
quota and keeps phones reliable when AI is paused.

## Decided by the user

- Fields: name, company, role, email, phone popup; buttons send/copy/VIP/phone;
  metrics below.
- Missing role/company → nothing shown; addable by hand.
- Names Title Case.
- Manual edits are never overwritten by AI.
- All four sections are bottom cards; open card fills remaining space,
  min height for 4 items, internal scroll; whole sidebar scrolls if too short.
- 20 conversations, 20 files (searchable across all), full colleague list
  (searchable), all scrollable inside the card.

- Recent conversations include to/cc participation, via a participants index.

## My calls (correctable)

- Clicking a colleague switches the sidebar to that contact.
- Phones can be added/edited by hand from the popup; fax numbers dropped.
- Google import also reads `organizations` (company/role); one-time full
  resync per Gmail account to backfill existing contacts.
- Empty cards stay listed with "Nothing yet"; default open card = conversations.
- Extraction creates the contact row if missing.

## Left to the builder

- Exact regex set for phone numbers; signature-block heuristic.
- Indexer batch size / yielding; orphan pruning cadence.
- Hash function for `extracted_sig_hash`.
- Tests: `titleCaseName`, phone regex, signature block extraction,
  merge rules (manual > google > signature), contacts queries,
  sidebar card open/close + persistence.
