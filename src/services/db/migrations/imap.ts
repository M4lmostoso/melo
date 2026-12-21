// DB migrations — IMAP / multi-account (v22–v44).
// Sliced verbatim from migrations.ts; the runner lives in ../migrations.ts.
// Each entry is a one-time, ordered, independent { version, description, sql }.
export const MIGRATIONS_IMAP = [
  {
    version: 22,
    description: "Add smart label rules table for AI-powered auto-labeling",
    sql: `
      CREATE TABLE smart_label_rules (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        label_id TEXT NOT NULL,
        ai_description TEXT NOT NULL,
        criteria_json TEXT,
        is_enabled INTEGER DEFAULT 1,
        sort_order INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (unixepoch())
      );
      CREATE INDEX idx_smart_label_rules_account ON smart_label_rules(account_id);
    `,
  },
  {
    version: 23,
    description: "Accept self-signed certificates for IMAP/SMTP",
    sql: `ALTER TABLE accounts ADD COLUMN accept_invalid_certs INTEGER DEFAULT 0;`,
  },
   {
     version: 24,
     description: "Reset contact frequency inflated by Google Contacts sync bug",
     sql: `UPDATE contacts SET frequency = 0;`,
   },
   {
     version: 25,
     description: "Add group_id to signatures for cross-account signature sharing",
     sql: `
       -- Add group_id column.
       -- SQLite does not support "IF NOT EXISTS" for ADD COLUMN,
       -- but this migration runs only once (version check in runner).
       ALTER TABLE signatures ADD COLUMN group_id TEXT;

       -- For existing signatures, set group_id = id (each is its own group/master)
       UPDATE signatures SET group_id = id WHERE group_id IS NULL;

       -- Add index for group lookups
       CREATE INDEX IF NOT EXISTS idx_signatures_group ON signatures(group_id);
     `,
   },
   {
     version: 26,
     description: "Add tombstone table for deleted IMAP UIDs to prevent zombie re-import",
     sql: `
       CREATE TABLE IF NOT EXISTS deleted_imap_uids (
         account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
         folder_path TEXT NOT NULL,
         uid INTEGER NOT NULL,
         deleted_at INTEGER NOT NULL DEFAULT (unixepoch()),
         PRIMARY KEY (account_id, folder_path, uid)
       );
       CREATE INDEX IF NOT EXISTS idx_deleted_imap_uids_account ON deleted_imap_uids(account_id, folder_path);
     `,
   },
   {
     version: 27,
     description: "Remove spurious DRAFT labels from IMAP INBOX threads caused by incorrect \\Draft flag handling",
     sql: `
       DELETE FROM thread_labels
       WHERE label_id = 'DRAFT'
         AND EXISTS (
           SELECT 1 FROM thread_labels tl2
           WHERE tl2.account_id = thread_labels.account_id
             AND tl2.thread_id = thread_labels.thread_id
             AND tl2.label_id = 'INBOX'
         );
     `,
   },
   {
     version: 28,
     description: "Separate SMTP credentials (smtp_username, smtp_password) for accounts that require different outgoing auth",
     sql: `
       ALTER TABLE accounts ADD COLUMN smtp_username TEXT;
       ALTER TABLE accounts ADD COLUMN smtp_password TEXT;
     `,
   },
   {
     version: 29,
     description: "Add direction (incoming/outgoing) and soft-delete (deleted_at) to tasks",
     sql: `
       ALTER TABLE tasks ADD COLUMN direction TEXT NOT NULL DEFAULT 'outgoing';
       ALTER TABLE tasks ADD COLUMN deleted_at INTEGER;
       CREATE INDEX IF NOT EXISTS idx_tasks_deleted ON tasks(deleted_at);
       CREATE INDEX IF NOT EXISTS idx_tasks_direction ON tasks(direction);
     `,
   },
   {
     version: 30,
     description: "Add standalone index on tasks(thread_id) for efficient thread-based grouping queries",
     sql: `
       CREATE INDEX IF NOT EXISTS idx_tasks_thread_id ON tasks(thread_id);
     `,
   },
  {
    version: 31,
    description: "Add message_embeddings table for local semantic search (RAG) and initialize embedding settings",
    sql: `
      CREATE TABLE IF NOT EXISTS message_embeddings (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        embedding TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at INTEGER DEFAULT (unixepoch()),
        PRIMARY KEY (message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_embeddings_account ON message_embeddings(account_id);
      CREATE INDEX IF NOT EXISTS idx_embeddings_account_created ON message_embeddings(account_id, created_at);

      INSERT OR IGNORE INTO settings (key, value) VALUES
        ('rag_enabled', 'false'),
        ('embedding_model', 'nomic-embed-text'),
        ('rag_chunk_size', '512'),
        ('rag_batch_size', '10');
    `,
  },
  {
    version: 32,
    description: "Migrate message_embeddings to Base64-encoded binary (3x smaller than JSON), triggering clean re-indexing",
    sql: `
      DROP TABLE IF EXISTS message_embeddings;
      CREATE TABLE IF NOT EXISTS message_embeddings (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        embedding TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at INTEGER DEFAULT (unixepoch()),
        PRIMARY KEY (message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_embeddings_account ON message_embeddings(account_id);
      CREATE INDEX IF NOT EXISTS idx_embeddings_account_created ON message_embeddings(account_id, created_at);
    `,
  },
  {
    version: 33,
    description: "Add urgency/sentiment/heat scores to threads and interaction_history table for sender reputation engine",
    sql: `
      ALTER TABLE threads ADD COLUMN urgency_score REAL DEFAULT 0;
      ALTER TABLE threads ADD COLUMN sentiment_score REAL DEFAULT 0;
      ALTER TABLE threads ADD COLUMN manual_urgency_override INTEGER DEFAULT 0;
      ALTER TABLE threads ADD COLUMN is_heat_extinguished INTEGER DEFAULT 0;

      CREATE TABLE IF NOT EXISTS interaction_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        from_address TEXT NOT NULL,
        action TEXT NOT NULL,
        thread_id TEXT,
        created_at INTEGER DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_interaction_account_from ON interaction_history(account_id, from_address, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_interaction_created ON interaction_history(created_at);

      INSERT OR IGNORE INTO settings (key, value) VALUES
        ('ai_urgency_mute_window_days', '30'),
        ('ai_urgency_mute_threshold', '3'),
        ('ai_urgency_auto_extinguish', 'true');
    `,
  },
  {
    version: 34,
    description: "Add temporal urgency decay settings and RAG priority domains for contextual boosting",
    sql: `
      INSERT OR IGNORE INTO settings (key, value) VALUES
        ('ai_urgency_decay_start_days', '20'),
        ('ai_urgency_decay_floor_days', '30'),
        ('rag_priority_domains', '');
    `,
  },
  {
    version: 35,
    description: "Add per-account rag_enabled flag and global behavioral intelligence settings",
    sql: `
      ALTER TABLE accounts ADD COLUMN rag_enabled INTEGER DEFAULT 0;

      INSERT OR IGNORE INTO settings (key, value) VALUES
        ('ai_behavior_enabled', 'true'),
        ('ai_urgency_enabled', 'true');
    `,
  },
  {
    version: 36,
    description: "Fix message_embeddings FK mismatch: reference composite PK (account_id, id) instead of standalone id",
    sql: `
      DROP TABLE IF EXISTS message_embeddings;
      CREATE TABLE IF NOT EXISTS message_embeddings (
        message_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        embedding TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at INTEGER DEFAULT (unixepoch()),
        PRIMARY KEY (account_id, message_id),
        FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_embeddings_account ON message_embeddings(account_id);
      CREATE INDEX IF NOT EXISTS idx_embeddings_account_created ON message_embeddings(account_id, created_at);
    `,
  },
  {
    version: 37,
    description: "Add app_icon_style setting for dock/tray icon appearance preference",
    sql: `
      INSERT OR IGNORE INTO settings (key, value) VALUES ('app_icon_style', 'auto');
    `,
  },
  {
    version: 38,
    description: "Migrate message_embeddings from Base64 TEXT to binary BLOB for native Rust vector search; clears existing data to force re-indexing",
    sql: `
      DROP TABLE IF EXISTS message_embeddings;
      CREATE TABLE IF NOT EXISTS message_embeddings (
        message_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        embedding BLOB,
        model TEXT NOT NULL DEFAULT 'nomic-embed-text',
        created_at INTEGER DEFAULT (unixepoch()),
        PRIMARY KEY (account_id, message_id),
        FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_embeddings_account ON message_embeddings(account_id);
      CREATE INDEX IF NOT EXISTS idx_embeddings_account_created ON message_embeddings(account_id, created_at);
    `,
  },
  {
    version: 39,
    description: "Fix IMAP attachment part IDs: move from gmail_attachment_id to imap_part_id for rows populated before the column separation was in place",
    sql: `
      UPDATE attachments
      SET imap_part_id = gmail_attachment_id, gmail_attachment_id = NULL
      WHERE imap_part_id IS NULL
        AND gmail_attachment_id IS NOT NULL
        AND message_id LIKE 'imap-%';
    `,
  },
  {
    version: 40,
    description: "Add composite indexes to eliminate full-table-scans in unread-count and label-filter queries",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_threads_account_unread
        ON threads(account_id, is_read);

      CREATE INDEX IF NOT EXISTS idx_thread_labels_thread
        ON thread_labels(account_id, thread_id);

      CREATE INDEX IF NOT EXISTS idx_thread_categories_thread
        ON thread_categories(account_id, thread_id);
    `,
  },
  {
    version: 41,
    description: "Add per-account color, include_in_global flag, sort_order for Spark-style multi-account sidebar; index messages for unified inbox subquery",
    sql: `
      ALTER TABLE accounts ADD COLUMN color TEXT DEFAULT NULL;
      ALTER TABLE accounts ADD COLUMN include_in_global INTEGER DEFAULT 1;
      ALTER TABLE accounts ADD COLUMN sort_order INTEGER DEFAULT 0;

      CREATE INDEX IF NOT EXISTS idx_messages_thread_account_date
        ON messages (thread_id, account_id, date DESC);
    `,
  },
  {
    version: 42,
    description: "Ensure accounts.color/include_in_global/sort_order columns exist (repair for v41 partial failures)",
    sql: `
      ALTER TABLE accounts ADD COLUMN color TEXT DEFAULT NULL;
      ALTER TABLE accounts ADD COLUMN include_in_global INTEGER DEFAULT 1;
      ALTER TABLE accounts ADD COLUMN sort_order INTEGER DEFAULT 0;
    `,
  },
  {
    version: 43,
    description: "Add display label column to accounts for custom in-app identification (e.g. Work, Personal)",
    sql: `
      ALTER TABLE accounts ADD COLUMN label TEXT DEFAULT NULL;
    `,
  },
  {
    version: 44,
    description: "Add user_label and user_color columns to calendars for per-calendar customization (CalDAV)",
    sql: `
      ALTER TABLE calendars ADD COLUMN user_label TEXT DEFAULT NULL;
      ALTER TABLE calendars ADD COLUMN user_color TEXT DEFAULT NULL;
    `,
  },
  {
    version: 67,
    description: "Track UIDs the server lists but repeatedly refuses to serve (unfetchable skip-list), so the self-healing reconcile stops re-grinding them after a configurable number of attempts while keeping them visible to the user",
    sql: `
      CREATE TABLE IF NOT EXISTS imap_unfetchable_uids (
        account_id TEXT NOT NULL,
        folder_path TEXT NOT NULL,
        uid INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
        last_attempt_at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (account_id, folder_path, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_unfetchable_account ON imap_unfetchable_uids(account_id);
    `,
  },
  {
    version: 68,
    description: "Add reason column to imap_unfetchable_uids to distinguish real fetch failures from cross-folder duplicates (served by the server but deliberately not stored), and reset the table: existing rows are overwhelmingly duplicates misrecorded as failures",
    sql: `
      ALTER TABLE imap_unfetchable_uids ADD COLUMN reason TEXT NOT NULL DEFAULT 'error';
      DELETE FROM imap_unfetchable_uids;
    `,
  },
  {
    version: 69,
    description: "Add ignored flag to imap_unfetchable_uids so the user can acknowledge a permanently-unfetchable message and exclude it from the sidebar sync warning (restorable from Settings)",
    sql: `
      ALTER TABLE imap_unfetchable_uids ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 70,
    description: "Skip-list the orphaned twin UID of messages whose imap_uid was ping-ponged by the same-folder dedup (Exchange/DavMail keeps two copies of a sent message under different UIDs); without this the reconcile re-downloads their full bodies every maintenance cycle",
    sql: `
      INSERT OR IGNORE INTO imap_unfetchable_uids (account_id, folder_path, uid, attempts, reason)
      SELECT m.account_id, m.imap_folder,
             CAST(substr(m.id, length('imap-' || m.account_id || '-' || m.imap_folder || '-') + 1) AS INTEGER),
             1, 'duplicate'
      FROM messages m
      WHERE m.imap_uid IS NOT NULL
        AND m.imap_folder IS NOT NULL
        AND substr(m.id, 1, length('imap-' || m.account_id || '-' || m.imap_folder || '-')) = 'imap-' || m.account_id || '-' || m.imap_folder || '-'
        AND substr(m.id, length('imap-' || m.account_id || '-' || m.imap_folder || '-') + 1) != ''
        AND substr(m.id, length('imap-' || m.account_id || '-' || m.imap_folder || '-') + 1) NOT GLOB '*[^0-9]*'
        AND CAST(substr(m.id, length('imap-' || m.account_id || '-' || m.imap_folder || '-') + 1) AS INTEGER) != m.imap_uid
        AND NOT EXISTS (
          SELECT 1 FROM messages m2
          WHERE m2.account_id = m.account_id
            AND m2.imap_folder = m.imap_folder
            AND m2.imap_uid = CAST(substr(m.id, length('imap-' || m.account_id || '-' || m.imap_folder || '-') + 1) AS INTEGER)
        );
    `,
  },
  {
    version: 71,
    description: "Draft kill-list: RFC Message-IDs of server drafts the app deliberately deleted. DavMail/Exchange renumber draft UIDs after APPEND, so the send/discard-time EXPUNGE (which targets the APPENDUID) can miss the real copy; the leftover then re-imports as a phantom draft. The sync sweeps any is_draft row whose Message-ID is in this list, deleting it locally AND from the server at its current UID",
    sql: `
      CREATE TABLE IF NOT EXISTS draft_kill_list (
        account_id TEXT NOT NULL,
        message_id_header TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (account_id, message_id_header)
      );
    `,
  },
  {
    version: 72,
    description:
      "Chunked embeddings for semantic search: one row per passage instead of one per message. A single embedding truncated at ~1536 characters left everything past the first few paragraphs of a mail invisible to retrieval, and gave the answering model nothing but the subject and snippet to work from. chunk_text is stored alongside the vector so the matched passage — not the snippet — becomes the model's context. Clears existing vectors to force a re-index.",
    sql: `
      DROP TABLE IF EXISTS message_embeddings;
      CREATE TABLE message_embeddings (
        message_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        chunk_text TEXT,
        embedding BLOB,
        model TEXT NOT NULL,
        created_at INTEGER DEFAULT (unixepoch()),
        PRIMARY KEY (account_id, message_id, chunk_index),
        FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_embeddings_account ON message_embeddings(account_id);
      CREATE INDEX IF NOT EXISTS idx_embeddings_account_created ON message_embeddings(account_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_embeddings_message ON message_embeddings(account_id, message_id);
    `,
  },
  {
    version: 73,
    description:
      "Mark sent messages the server never confirmed. A send whose SMTP step reports success but whose copy cannot be established on the server (the APPEND to Sent is refused and no copy is found there) was written to the local Sent folder indistinguishable from a delivered email — the user saw 'sent' for a mail Exchange had in fact refused. The flag drives the warning badge and is cleared the moment a server copy is found or appended. The backfill flags the existing victims: local Sent rows with no server coordinates that still have a Sent-copy recovery op outstanding.",
    sql: `
      ALTER TABLE messages ADD COLUMN send_unconfirmed INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_messages_send_unconfirmed
        ON messages(account_id, send_unconfirmed) WHERE send_unconfirmed = 1;

      UPDATE messages SET send_unconfirmed = 1
      WHERE is_draft = 0
        AND imap_uid IS NULL
        AND imap_folder IS NULL
        AND id LIKE '%-sent-%'
        AND EXISTS (
          SELECT 1 FROM pending_operations po
          WHERE po.account_id = messages.account_id
            AND po.operation_type = 'appendToSent'
            AND po.status IN ('pending', 'failed')
            AND po.params LIKE '%' || messages.id || '%'
        );
    `,
  },
  {
    version: 74,
    description:
      "threads.snooze_since (unix seconds): when the snooze was set. Snooze is local-only, so a reply already brings the thread back on its own (the sync rebuilds its labels from the messages); the snooze checker ends a snooze as soon as someone other than the user wrote after this moment, instead of bringing the thread back a second time at expiry.",
    sql: `
      ALTER TABLE threads ADD COLUMN snooze_since INTEGER;
    `,
  },
  {
    version: 75,
    description:
      "Snooze holds against the sync. Snooze is local-only, and a dozen writers (the Rust IMAP/Gmail sinks rebuild a thread's labels from its messages on every sync, plus several JS paths) put INBOX back on a snoozed thread — a reply, or just a read flag set on the phone, made it reappear before its time. The trigger turns any INBOX insert on a still-snoozed thread into SNOOZED; waking and unsnoozing clear is_snoozed BEFORE adding INBOX, so they pass. snooze_until_reply = 1 is the opt-in 'come back early if someone replies' (the snooze checker ends it on a reply from someone other than the user). Snoozes that a sync had already brought back (INBOX present) are closed, as the user has seen them return.",
    sql: `
      ALTER TABLE threads ADD COLUMN snooze_until_reply INTEGER NOT NULL DEFAULT 0;

      UPDATE threads SET is_snoozed = 0, snooze_until = NULL, snooze_since = NULL
      WHERE is_snoozed = 1 AND EXISTS (
        SELECT 1 FROM thread_labels tl
        WHERE tl.account_id = threads.account_id AND tl.thread_id = threads.id AND tl.label_id = 'INBOX'
      );
      DELETE FROM thread_labels
      WHERE label_id = 'SNOOZED' AND NOT EXISTS (
        SELECT 1 FROM threads t
        WHERE t.account_id = thread_labels.account_id AND t.id = thread_labels.thread_id AND t.is_snoozed = 1
      );

      CREATE TRIGGER IF NOT EXISTS trg_thread_labels_snooze_hold
      AFTER INSERT ON thread_labels
      WHEN NEW.label_id = 'INBOX' AND EXISTS (
        SELECT 1 FROM threads t
        WHERE t.account_id = NEW.account_id AND t.id = NEW.thread_id AND t.is_snoozed = 1
      )
      BEGIN
        DELETE FROM thread_labels
        WHERE account_id = NEW.account_id AND thread_id = NEW.thread_id AND label_id = 'INBOX';
        INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id)
        VALUES (NEW.account_id, NEW.thread_id, 'SNOOZED');
      END;
    `,
  },
  {
    version: 76,
    description:
      "Blocked senders: exact, lower-cased addresses per account. New mail from them gets no notification and its thread is filed under the 'Blocked' label, archived and read (see blockedSenders.ts) — on Gmail AND IMAP, which the filter rules never reached.",
    sql: `
      CREATE TABLE IF NOT EXISTS blocked_senders (
        account_id TEXT NOT NULL,
        address TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (account_id, address)
      );
    `,
  },
  {
    version: 77,
    description:
      "Contact sidebar: profile columns on contacts (company, job title, phones, manual_fields, signature-extraction hash/time) and message_participants, an index of who took part in each message (from/to/cc) for the Conversations and Others-at-domain cards.",
    sql: `
      ALTER TABLE contacts ADD COLUMN company TEXT;
      ALTER TABLE contacts ADD COLUMN job_title TEXT;
      ALTER TABLE contacts ADD COLUMN phones TEXT;
      ALTER TABLE contacts ADD COLUMN manual_fields TEXT;
      ALTER TABLE contacts ADD COLUMN extracted_sig_hash TEXT;
      ALTER TABLE contacts ADD COLUMN extracted_at INTEGER;

      CREATE TABLE IF NOT EXISTS message_participants (
        account_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        date INTEGER NOT NULL,
        PRIMARY KEY (account_id, message_id, email, role)
      );
      CREATE INDEX IF NOT EXISTS idx_participants_email_date
        ON message_participants (email, date DESC);
    `,
  },
  {
    version: 78,
    description:
      "Keep message_participants in step with messages: follow in-place thread_id updates (re-threading) and drop rows when a message is deleted. SQL triggers so Rust writers are covered too.",
    sql: `
      CREATE TRIGGER IF NOT EXISTS trg_participants_thread_move
      AFTER UPDATE OF thread_id ON messages
      WHEN NEW.thread_id IS NOT OLD.thread_id
      BEGIN
        UPDATE message_participants SET thread_id = NEW.thread_id
        WHERE account_id = NEW.account_id AND message_id = NEW.id;
      END;

      CREATE TRIGGER IF NOT EXISTS trg_participants_message_delete
      AFTER DELETE ON messages
      BEGIN
        DELETE FROM message_participants
        WHERE account_id = OLD.account_id AND message_id = OLD.id;
      END;
    `,
  },
  {
    version: 79,
    description:
      "Contact sidebar: google_fields remembers which profile fields (company / job_title) Google Contacts wrote, so the signature AI never overwrites them (precedence manual > Google > signature > AI).",
    sql: `
      ALTER TABLE contacts ADD COLUMN google_fields TEXT;
    `,
  },
  {
    version: 80,
    description:
      "Default 'Has Attachments' smart folder gets its own icon (MailPaperclip, a custom envelope + paperclip): Paperclip was identical to the Attachments nav entry. A user-chosen icon is left alone.",
    sql: `
      UPDATE smart_folders SET icon = 'MailPaperclip'
      WHERE id = 'sf-attachments' AND icon = 'Paperclip';
    `,
  },
  {
    version: 81,
    description:
      "Dev builds ran an earlier v80 that set the 'Has Attachments' icon to FileStack, no longer in the sidebar icon map (it fell back to the Search magnifier). Move it to MailPaperclip too.",
    sql: `
      UPDATE smart_folders SET icon = 'MailPaperclip'
      WHERE id = 'sf-attachments' AND icon IN ('Paperclip', 'FileStack');
    `,
  },
  {
    version: 82,
    description:
      "Case-insensitive sender lookups: messages keep the From address as written ('D.Gando@…') while contacts store it lowercased, so the contact sidebar's exact match counted 0 mails for every sender who capitalises their address. Queries now compare LOWER(from_address); this index keeps them off a full scan.",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_messages_from_lower ON messages(LOWER(from_address));
    `,
  },
  {
    version: 83,
    description:
      "Automatic commitment extraction. commitment_scan_queue records every message the scanner has seen (pending/done/skipped/duplicate/failed), so each mail is analysed at most once — keyed per local row and checked by RFC Message-ID, because the same mail can live in Sent and another folder. auto_task_tombstones keeps auto tasks the user deleted after the 7-day purge, so a later postponement does not resurrect them. accounts.commitment_enabled_at is the per-account 'new mail from here on' watermark (NULL = account not analysed).",
    sql: `
      CREATE TABLE IF NOT EXISTS commitment_scan_queue (
        account_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        message_key TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        processed_at INTEGER,
        PRIMARY KEY (account_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cq_key ON commitment_scan_queue(account_id, message_key);
      CREATE INDEX IF NOT EXISTS idx_cq_status ON commitment_scan_queue(status, created_at);
      CREATE TABLE IF NOT EXISTS auto_task_tombstones (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        thread_id TEXT,
        thread_account_id TEXT,
        direction TEXT,
        title TEXT,
        evidence TEXT,
        deleted_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_auto_tombstones_thread ON auto_task_tombstones(thread_account_id, thread_id);
      ALTER TABLE accounts ADD COLUMN commitment_enabled_at INTEGER;
      ALTER TABLE tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
      ALTER TABLE tasks ADD COLUMN source_message_key TEXT;
      ALTER TABLE tasks ADD COLUMN evidence TEXT;
      ALTER TABLE tasks ADD COLUMN done_hint_text TEXT;
      ALTER TABLE tasks ADD COLUMN done_hint_from TEXT;
      ALTER TABLE tasks ADD COLUMN done_hint_at INTEGER;
      ALTER TABLE tasks ADD COLUMN done_hint_message_key TEXT;
    `,
  },
  {
    version: 84,
    description:
      "Trashing a thread soft-deletes its open auto tasks; tasks.deleted_with_thread marks them so restoring the thread from Trash (or undoing the trash) brings back exactly those, never tasks the user deleted by hand.",
    sql: `
      ALTER TABLE tasks ADD COLUMN deleted_with_thread INTEGER NOT NULL DEFAULT 0;
    `,
  },
];
