<p align="center">
  <img src="assets/icon.png?v1" alt="Melo" width="200" height="200" style="border-radius: 24px;" />
</p>

<h1 align="center">Melo</h1>

<p align="center">
  <em><strong>Another email client. Yes, really. No, we're not sorry.</strong></em>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="License: GPL v3" /></a>
  <a href="https://github.com/M4lmostoso/melo/actions/workflows/ci.yml"><img src="https://github.com/M4lmostoso/melo/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="CLA.md"><img src="https://img.shields.io/badge/PRs-CLA%20required-orange.svg" alt="CLA required" /></a>
</p>

<p align="center">
  <img src="assets/screenshot.jpg" alt="Melo: mail with an AI thread summary, calendar, and tasks" width="100%" />
</p>

<p align="center"><sub>Mail, calendar, tasks. Three windows, one app, zero inbox (not included).</sub></p>

---

Melo is a **desktop email client** built with Tauri v2, React 19, and Rust. Apparently SQLite, a Rust binary, **nine** AI providers, a task manager, a calendar, semantic search, phishing detection, RFC 8058 one-click unsubscribe, Italian certified mail support and an urgency engine with temporal decay still weren't enough reasons to just use Thunderbird.

It is **offline-first**, **privacy-first**, and, if we're being honest, **feature-count-first**.

---

## ⬇️ Download

macOS only, for now. Grab the dmg for your Mac:

- **Apple Silicon** (M1 and later): [Melo_aarch64.dmg](https://github.com/M4lmostoso/melo/releases/latest/download/Melo_aarch64.dmg)
- **Intel**: [Melo_x64.dmg](https://github.com/M4lmostoso/melo/releases/latest/download/Melo_x64.dmg)

Both links always point to the [latest release](https://github.com/M4lmostoso/melo/releases/latest). Open the dmg and drag Melo into Applications. After that, Melo updates itself.

**First launch**: Melo isn't signed with an Apple Developer certificate (yet), so macOS will refuse to open it the first time. Go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**. If macOS instead says the app "is damaged", it isn't: run this once in Terminal and open it again:

```bash
xattr -cr /Applications/Melo.app
```

---

## ✨ Features

### 📬 Email (you know, the thing)

Multi-account, because you definitely need your work Gmail, your personal Gmail, your iCloud alias, your Outlook from 2009, and the Fastmail you set up to feel sophisticated. Gmail via OAuth PKCE, everything else via IMAP/SMTP with auto-discovery, plus a step-by-step guide for Outlook, which needs one. Custom colors, drag-drop reordering, `Cmd/Ctrl+1…9` to jump between accounts and `Cmd/Ctrl+0` for the unified view where all your problems live together in harmony.

**Sync strategy**: Gmail History API, IMAP UID tracking, IMAP IDLE push (per folder, configurable), UIDVALIDITY monitoring, exponential retry queues (60s → 300s → 900s → 3600s), and tombstone tables so messages you deleted stay deleted. We have thought about this more than you have. We have thought about this more than anyone should.

**Messages the server refuses to hand over** get counted, listed, and explained in a little amber warning instead of silently vanishing. You can ignore them. Officially. With a button.

**Move between accounts**: drag a thread from Gmail to your IMAP account and it keeps its original date and read state, instead of arriving as an "unread email from today" like it just got out of a time machine.

**🇮🇹 PEC (Posta Elettronica Certificata)**: turn on PEC mode per account and the 400 acceptance/delivery receipts that come with every certified email go to a dedicated "Ricevute" folder, already marked as read. If you don't know what PEC is, congratulations on not living in Italy's bureaucracy.

---

### 📖 Reading

- Thread view. Chronological. As God intended.
- Reading pane: right, bottom, or hidden (for the "I process email by vibes" crowd)
- Draggable divider for the list width, because 347px felt wrong and you knew it
- Mark-as-read: immediately, after 2 seconds, or manually. A philosophical choice about your relationship with attention
- Read/unread filter, for when you want to see only the problems you haven't looked at yet
- Pop-out windows for threads and attachment previews (Space opens, Esc closes, like Quick Look but with fewer opinions from Apple)
- Print, export `.eml`, raw MIME source. For when you need to prove to IT that yes, the email did say that
- **Transparent signature logos in dark mode**: that white rectangle around your colleague's company logo? Gone. We wrote a color matrix filter for it. We regret nothing.

---

### ✍️ Compose

TipTap rich text editor with markdown shortcuts. Because you deserve `**bold**` to just work without opening a toolbar like it's 2004.

- **Auto-save every 3 seconds** locally + server sync every 18 seconds. Your half-written passive-aggressive reply to Karen will survive a kernel panic
- **Undo Send** (configurable window). For when you hit send and immediately achieve enlightenment
- **Schedule Send** with "tomorrow morning" and "Monday morning" presets, so you can look like someone who works normal hours
- **Send & Archive**: closing the loop should cost one click, not two
- **Outgoing queue**: if the server refuses your email, Melo tells you. This sounds obvious. It took a surprising amount of work, because some Exchange servers say "OK" and then quietly don't send anything. Melo now checks the Sent folder before believing them. Trust issues, implemented
- Signatures, templates, From aliases, and an attachment library searchable by name, sender, type, and date. Yes, we indexed your attachments. You're welcome.

---

### 🗂️ Organization

- Gmail labels with colors, IMAP folder mapping. The great schism, handled
- **Smart Folders**: saved searches with dynamic tokens like `__TODAY__` and `__LAST_7_DAYS__`. They sound like environment variables. They are not.
- **Filter rules**: from/subject/body/attachment → label, archive, trash, star, mark read. Declarative triage for people who have given up on inbox zero but haven't given up on *trying*
- **Smart Labels (AI)**: describe in plain Italian or English what you want labeled. The AI figures it out. We didn't expect to ship this either.
- **Quick Steps**: up to 18 actions in one click. Eighteen. We ran out of reasons why you'd need 19.
- **Multi-select** with proper macOS semantics (Cmd-click, Shift-click, Shift+arrows) and a bulk actions bar
- **Move to folder** (`V`), then `1` `2` `3` for your last three destinations. Muscle memory as a service.
- **Undo** (`Z`) for archive, trash, spam, move, label and read actions. Everyone deserves a second chance. Not a third one: the toast closes.
- Star. Pin. Mute (silences notifications and drops urgency, the digital equivalent of a polite restraining order). **Block sender**, the impolite one.
- Two-phase trash: trash, then permanent delete. For the indecisive.

---

### 🔍 Search

Gmail-style operators: `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `before:`, `after:`, `label:`, `in:trash`. Full-text search runs locally on a trigram FTS5 index that handles `mario@x.it`, `report.pdf` and `d'accordo` without throwing a syntax error. (It used to throw one. We don't talk about it.)

Results are ranked by actual relevance: subject and sender weigh more than body, recent beats ancient, starred and unread get a nudge. A newsletter that mentions your keyword 40 times no longer beats the email with that exact subject.

**Command palette** (`Ctrl+K` or `/`): fuzzy search over emails, labels, folders, and actions. For people who have decided menus are a form of suffering.

**Ask Inbox** (`I`): ask in plain language, like *"What did Mario say about the meeting?"*. The AI searches your local database (keyword + semantic, fused) and answers with clickable citations of the exact passage. It works. We're a little unsettled too.

---

### ✅ Task Manager

Because email clients now come with task managers. This is the world we live in.

- Priorities: none, low, medium, high, urgent. A scale that accurately reflects the gap between what your manager says and what they mean
- Subtasks, tags, due dates, recurring tasks (daily/weekly/monthly/yearly with intervals)
- Drag-to-reorder. Filters. Grouping by priority, deadline, or tag.
- **Linked to the email thread**, so "reply to this" lives next to the thing you need to reply to
- **AI task extraction** (`T`): the AI reads the email and suggests title, description, priority, and due date. You still have to do the task. We cannot help you there.

---

### 💤 Snooze, Follow-up & Subscriptions

- **Snooze** (`H`): make a thread disappear and reappear when you choose. Like adulting, but scheduled.
- **Follow-up reminders**: get notified when nobody replies within a set window. Passive-aggressive, but automated.
- **Bundles**: group newsletters by sender and deliver them as a batch, daily or weekly. Your morning digest of things you subscribed to in 2021 and haven't had the heart to cancel.
- **Split inbox**: Primary, Updates, Promotions, Social, Newsletters, with AI categorization and optional auto-archive per category. Gmail invented this. We just didn't want you to miss it.
- **Unsubscribe** (`U`): RFC 8058 one-click POST, `mailto:` on any account, or the link at the bottom of the email when the sender forgot the header. Never on spam: unsubscribing from spam just confirms you exist.
- **Subscriptions control center**: every newsletter sender in one list, with "unsubscribe & archive" or "unsubscribe & delete". Receipts from people you actually reply to are left alone. Mass destruction, but with manners.

---

### 🤖 AI: 9 Providers, 0 Excuses

| Provider           | Notes                                                         |
| ------------------ | ------------------------------------------------------------- |
| Claude (Anthropic) | The one with taste                                            |
| OpenAI             | You've heard of it                                            |
| Google Gemini      | Now on the new SDK, since the old one retired without notice  |
| Ollama             | Local. Your laptop fan will have opinions                     |
| GitHub Copilot     | For the people who already pay for it and want to feel it     |
| Kilo Gateway       | OpenAI-compatible router, free models included                |
| Groq               | Fast. Rate-limited. Fast at being rate-limited                |
| NVIDIA NIM         | Free developer tier, ~40 requests/minute, the default         |
| Requesty           | One more router, because eight felt like an odd number        |

Model lists are fetched **live** from each provider's API, so you can pick whatever they released this morning. If your model gets retired, Melo notices and picks a working one, but only after actually testing that yours is dead. We don't override your choices on a hunch.

You can use **a different model for writing** than for background work: a cheap fast model sorts your inbox, a better one writes your replies.

**What the AI actually does:**

- **Thread summaries**: cached, because re-summarizing the same chain every time would be slow and philosophically wasteful
- **Smart replies**: 2–3 suggestions. You pick one, edit it slightly to feel human, send it
- **AI Compose & transform**: formal, casual, grammar fix, translate, shorten, expand, simplify. The full spectrum of "I know what I want to say but not how"
- **Auto-draft replies**: learns your style from your sent mail. Slightly unsettling. Very useful. It also knows your signature is added automatically and stops writing it twice
- **Urgency scoring** (0–1, with temporal decay over a configurable window). Not all unread email is equally urgent, and your inbox knows it even if you don't
- **Reputation engine**: senders who habitually cry wolf lose credibility, based on how you mute, reply, and create tasks. Justice, but algorithmic
- **Smart Judge**: when you reply to an urgent email, the AI checks whether your reply actually resolved it. It is judging you. Constructively
- **Semantic search**: Ollama embeddings per passage, fused with full-text search. Finds what you meant, not just what you typed
- **Soul**: edit the AI's personality in a Markdown file. Calm, direct, no exclamation marks. You can change it. We'd rather you didn't.

**Rate limits, handled like an adult**: background work and things you clicked get separate lanes. When a provider says "429, slow down", Melo backs off politely, keeps background jobs waiting, and never makes you wait for something you asked for. Free tiers are not punished for being free.

All AI runs locally or through your own API keys. Your emails are not used to train anything. This is not a disclaimer we enjoy writing.

---

### 📅 Calendar

Day, week, month views. Google Calendar via OAuth (same token as Gmail, because we're not monsters) and **CalDAV** with auto-discovery. Multi-calendar with colors, create events from time slots, accept invites from the email itself, reminders every 60 seconds. Does not yet brew coffee.

---

### 🔐 Security & Privacy

**Phishing detection**: 10 heuristic rules with adjustable sensitivity. IP-based URLs, homograph attacks, suspicious TLDs, URL shorteners, display/real URL mismatch, dangerous protocols (`javascript:`, `data:`), brand impersonation, subdomain spoofing. We watch the links so you don't have to.

**Authentication badges**: SPF/DKIM/DMARC with click-for-details. Know who actually sent what.

**Privacy:**

- Remote images blocked by default (tracking pixels get nothing), allowlist per sender
- Email HTML rendered in a sandboxed iframe, sanitized with DOMPurify
- IMAP/SMTP passwords encrypted AES-256-GCM, with the key in your OS keychain
- No cloud sync of credentials or content. There is no cloud. There is only you.
- Link confirmation before opening any URL

---

### 🎨 Interface & Customization

**Themes:** Light, Dark, System, plus 9 accent presets named like a paint collection at a boutique hardware store: *Ink Black, Prussian Blue, Sage, Iris, Claret, Persimmon, Amber, Slate, Indigo.*

**Interface style:** *Classic*, or *Cards* with floating panels, as seen in the screenshot above. Cards came later. Classic stays pixel-identical, and there's a test making sure.

**Layout:** collapsible sidebar (icons only, with unread badges), reading pane position, customizable and reorderable sidebar items, pop-out thread and compose windows. We have opinions about window sizes. They are non-negotiable.

**Font scale:** Small, Default, Large, Extra Large, for when "zoom" feels too aggressive.

**Density:** Compact, Default, Spacious, for when you want to feel like you have fewer or more emails than you actually do.

**Languages:** English and Italian, every string, every button. Adding a key to only one of them counts as a bug here.

---

### ⌨️ Keyboard Shortcuts (all customizable)

| Key               | Action                                                 |
| ----------------- | ------------------------------------------------------ |
| `J` / `K`         | Next / Previous thread                                 |
| `O` / `Enter`     | Open thread                                            |
| `C`               | New email                                              |
| `R` / `A` / `F`   | Reply / Reply All / Forward                            |
| `E`               | Archive                                                |
| `#`               | Trash (permanent delete if already in trash)           |
| `!`               | Spam / not spam                                        |
| `Z`               | Undo last action                                       |
| `S` / `P`         | Star / Pin                                             |
| `M`               | Mute                                                   |
| `H`               | Snooze                                                 |
| `U`               | Unsubscribe                                            |
| `T`               | Extract task (AI)                                      |
| `V`               | Move to folder (then `1` `2` `3` for recent ones)      |
| `I`               | Ask Inbox (AI)                                         |
| `?`               | Show shortcut help                                     |
| `/` or `Ctrl+K`   | Command palette                                        |
| `G` + key         | Go to Inbox, Starred, Sent, Drafts, categories, Tasks… |
| `Cmd/Ctrl+1…9`/`0`| Switch account / unified view                          |
| `F5`              | Manual sync                                            |
| `Ctrl+Shift+C`    | Compose (global system shortcut, works when minimized) |

Full list in [docs/keyboard-shortcuts.md](docs/keyboard-shortcuts.md). Yes, there's a full list. Yes, it's longer.

---

### 🖥️ System Integration

- System tray with unread badge and "Check Mail" menu
- Autostart at boot (optional, we respect your morning routine)
- Single instance enforcement (one app, no chaos)
- Deep links: `melo://` and `mailto:`
- Native notifications with configurable sounds and VIP senders. Every suppressed notification is logged with a reason, so "why didn't it ping me" has an answer
- **Offline mode**: archive, delete, label and reply on a plane. Everything is queued and sent when the connection comes back. Melo also notices when Wi-Fi is "connected" but nothing actually works, which is most hotel Wi-Fi
- **Auto-updates**, signed. They work now. They didn't before. Details withheld for dignity
- Built-in help with a page for every feature, because nobody reads the README either (hi)

---

### 💾 Database

SQLite + FTS5. **81 migrations. 40-something tables.** Tests outnumber some of the tables' rows.

Accounts, threads, messages, attachments, contacts, signatures, filters, smart labels, quick steps, tasks, calendar events, the offline queue, snooze state, bundles, AI style profiles, passage-level embeddings, AI cache, phishing and image allowlists, tombstones, kill-lists, skip-lists. We have a table for drafts we've killed so they can't come back from the dead. That is a real sentence about a real table.

It is, at this point, a small ERP system that also receives email.

---

## 🏗️ Tech Stack

- **Frontend**: React 19 + TypeScript, Zustand, Tailwind CSS v4
- **Backend**: Rust (Tauri v2), `async-imap`, `mail-parser`, `lettre`
- **Database**: SQLite + FTS5 (trigram)
- **Email**: IMAP/SMTP, Gmail API
- **AI**: Anthropic, OpenAI, Google Gemini, Ollama, GitHub Copilot, Kilo, Groq, NVIDIA NIM, Requesty
- **Calendar**: Google Calendar API, CalDAV
- **Rich Text**: TipTap
- **Sync**: Gmail History API, IMAP IDLE, exponential retry queues

---

## 🤷 Philosophy

Melo started as an email client and gradually became a productivity suite with email as its legal guardian. It is opinionated about what a good email experience looks like, slightly paranoid about privacy, and unreasonably thorough about edge cases, mostly because each edge case has eaten at least one real email first.

It will not make you enjoy email. Nothing will. But it will make it faster, quieter, and less likely to phish you.

---

## 🤝 Contributing

Melo is open source, but it is **not an open-contribution free-for-all.**

We welcome issues, bug reports, and feature requests. However, **code
contributions are accepted only from contributors who have agreed to our
[Contributor License Agreement (CLA)](CLA.md).** The CLA grants the project the
right to relicense contributed code — including under a future commercial
edition — which keeps Melo's licensing under unified control. Pull requests from
contributors who have not agreed to the CLA cannot be merged.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow.

## 📄 License

Melo is licensed under the **[GNU General Public License v3.0 or later](LICENSE)**
(GPL-3.0-or-later). In short: you are free to use, study, share, and modify Melo,
but any distributed derivative work must also be released under the GPL.

Melo is a fork of [Velo](https://github.com/avihaymenahem/velo), which is licensed
under the Apache License 2.0. Portions derived from Velo remain under that license
— see [LICENSE-APACHE](LICENSE-APACHE) and [NOTICE](NOTICE) for details. Apache 2.0
is GPL-compatible, so the combined work is distributed under GPLv3 while preserving
Velo's original attribution.

---

*Built with Tauri, React, Rust, SQLite, and a concerning amount of conviction that this was a good idea.*
