# Changelog

> Melo is a fork of [Velo](https://github.com/avihaymenahem/velo), an open-source desktop email client built with Tauri + React. Velo's original work provided the foundation — multi-account Gmail/IMAP, JWZ threading, rich text composition, smart inbox categories — on top of which Melo has built hundreds of improvements, new features, and its own visual identity. Thanks to Avi Haymenahem and the contributors to the original project.

---

## [0.2.4](https://github.com/M4lmostoso/melo/compare/v0.2.3...v0.2.4) (2027-01-01)


### Features

* add email sender phishing warnings, calendar conflict detection, and search improvements ([716b9cd](https://github.com/M4lmostoso/melo/commit/716b9cd50d4e3dd137c10eff4cc2dbd38aa94fa7))


### Performance Improvements

* optimize thread reconciliation by using covering index and lazy loading details ([00a3c3b](https://github.com/M4lmostoso/melo/commit/00a3c3baff5aa68e8b8eaca23dbe5d1a54cb6dc3))

## [0.2.3](https://github.com/M4lmostoso/melo/compare/v0.2.2...v0.2.3) (2026-12-29)


### Features

* add archive view and move-to-inbox support ([db79ce7](https://github.com/M4lmostoso/melo/commit/db79ce726e83084189f974ef0803655959e4e41d))
* add auto-label locking to prevent re-applying labels to user-modified threads ([ead0a97](https://github.com/M4lmostoso/melo/commit/ead0a97836920f0cabfefbb8893144cc24a96f72))
* add drag-and-drop reordering for labels ([8df87de](https://github.com/M4lmostoso/melo/commit/8df87de1c7cb08f222ddfa00225e2852a9a3718f))
* add support for standalone and mail-linked CalDAV calendar accounts ([e5c0b28](https://github.com/M4lmostoso/melo/commit/e5c0b288a9a4f5fff6f2f25caba7ffb46bc9d28d))
* mark latest message unread when a snooze expires ([35f76db](https://github.com/M4lmostoso/melo/commit/35f76dbdd2f2e14b4b84bf185db64cb087cc0265))
* **pec:** verify the provider signature on PEC envelopes ([6a7d806](https://github.com/M4lmostoso/melo/commit/6a7d80692dd0d24c87d1babdf43de31b9650fb9a))
* sync thread auto tasks with trash state and undo actions ([52e1800](https://github.com/M4lmostoso/melo/commit/52e1800006d86cfe3fc77dc726781a724f6b085c))


### Bug Fixes

* insert added threads in correct folder order instead of prepending ([29aaf00](https://github.com/M4lmostoso/melo/commit/29aaf00946fb63f752095bd9f35c51bbf7df9418))

## [0.2.2](https://github.com/M4lmostoso/melo/compare/v0.2.1...v0.2.2) (2026-12-20)


### Features

* add background task to sweep orphaned attachment cache files ([220e4fd](https://github.com/M4lmostoso/melo/commit/220e4fd58b7304ab789f98d61bf0f8c36a993fd2))
* add stable macOS download links and workflow step to upload stable dmg assets ([ad83d2e](https://github.com/M4lmostoso/melo/commit/ad83d2e28557a35c9a62fd05bad442f60c181c50))
* add toggle to hide or show signature images in attachment library ([0dfe8d6](https://github.com/M4lmostoso/melo/commit/0dfe8d67234766052c72168f9d17c6bc134b3846))
* add unread badge support for snoozed threads in sidebar ([8c3eac4](https://github.com/M4lmostoso/melo/commit/8c3eac437478e45b525ca3bde54877846c605f06))
* automatic commitment extraction from new mail ([488e480](https://github.com/M4lmostoso/melo/commit/488e48024c7d9d9d0eaaf96fdd9f90d33a593a04))
* introduce custom DatePicker component and integrate across app ([7aeab0f](https://github.com/M4lmostoso/melo/commit/7aeab0ffb34ab6e1ad40a52008a98c7aba297060))
* replace swipe-to-archive with swipe-to-snooze on thread cards ([cff67ee](https://github.com/M4lmostoso/melo/commit/cff67eefdfed4aad4a445985089b94a19fcbea93))
* update Gmail attachment persistence to deduplicate rows using stable part IDs ([308eb20](https://github.com/M4lmostoso/melo/commit/308eb20c75dde60fdcc0e86ffe234eb45e76a4fe))


### Bug Fixes

* always state the task title language to the AI extractors ([590e0a5](https://github.com/M4lmostoso/melo/commit/590e0a52334ad2d42f44315b85b82544a15bd69e))
* disable right swipe snooze action in trash and drafts views ([b7065ac](https://github.com/M4lmostoso/melo/commit/b7065ac4f7eeef7dc81da4baad70cbb1acf52a62))
* portal AccountSwitcher menu to body when collapsed to prevent clipping ([4beded0](https://github.com/M4lmostoso/melo/commit/4beded08918f12d7212decd6e4aa09d752559d8a))
* support raw IMAP auth results header in AuthBadge and parse during sync ([479d391](https://github.com/M4lmostoso/melo/commit/479d39167bfef22b53eb18a72676f2ba5d181bd9))

## [0.2.1](https://github.com/M4lmostoso/melo/compare/v0.2.0...v0.2.1) (2026-12-18)


### Features

* add attachment name matching to vector search and ask inbox pipeline ([86ad1d8](https://github.com/M4lmostoso/melo/commit/86ad1d845ff097210df2a76a40663b85dc945093))
* add macOS-backed spell checker, TipTap decorations, and right-click menu ([5703317](https://github.com/M4lmostoso/melo/commit/57033175c0c97562fe54cc32325a4578d6fac903))
* add NavIconBadge component to display unread counts in collapsed sidebar ([34dab1e](https://github.com/M4lmostoso/melo/commit/34dab1e2095b38652f6729631239bb41e6a26876))
* add transparent background detection and caching for signature images ([33fdc7a](https://github.com/M4lmostoso/melo/commit/33fdc7ad6e93c0f66bed0994c505bd690ceac5b0))
* skip white-to-alpha filter on signature images with transparent backgrounds ([5e918a4](https://github.com/M4lmostoso/melo/commit/5e918a4167bc1566625e096894d7b1a42e089b10))


### Bug Fixes

* **composer:** harden spell checker after review ([497cac0](https://github.com/M4lmostoso/melo/commit/497cac0daf6eed75b1588f62feabffa6c92dea12))
* filter embedding backfill counts by chunk index to match message totals ([7bb7410](https://github.com/M4lmostoso/melo/commit/7bb7410120da818452c13b5a0175b4e2b56fbee1))
* improve AI task extraction speed and date handling with reasoning controls ([524d18a](https://github.com/M4lmostoso/melo/commit/524d18aba0f8cf3db51382b62f67960e0ff9ead8))
* preserve user and AI auto-labels when recalculating thread stats ([537ccad](https://github.com/M4lmostoso/melo/commit/537ccad66e612194b55e4ec8761e08cc6e63a361))


### Performance Improvements

* optimize contact search query performance using unary plus for index affinity bypass ([75776f0](https://github.com/M4lmostoso/melo/commit/75776f06f355d945ed8bfdc2ff14f861b02da0c2))

## [0.2.0](https://github.com/M4lmostoso/melo/compare/v0.1.16...v0.2.0) (2026-12-13)


### ⚠ BREAKING CHANGES

* add signature white-to-transparent conversion filter for dark theme

### Features

* add block sender feature with settings manager and context menu integration ([0581a2c](https://github.com/M4lmostoso/melo/commit/0581a2c9c198efa3ff8a2e90d52f71f7b23c8172))
* add cards interface style option and theme support ([652b04a](https://github.com/M4lmostoso/melo/commit/652b04af8cd95e02f0d3efc5491512ab7ba7d423))
* add comprehensive snooze features with early return on reply and unsnooze support ([2c725f2](https://github.com/M4lmostoso/melo/commit/2c725f2256f9b06ebe983115aad31e1df953a334))
* add horizontal overflow scrolling to action bar and improve contact sidebar cards layout ([986d7fa](https://github.com/M4lmostoso/melo/commit/986d7fa6604a83f01e2aeaf69ce41de05b4bc136))
* add recent move targets and account switching shortcuts ([14aae2b](https://github.com/M4lmostoso/melo/commit/14aae2be7a072a7faceb399126737bb06069b271))
* add sender avatars and account avatar editor ([5e4a319](https://github.com/M4lmostoso/melo/commit/5e4a319166d11808de057ffdfc611312b8994280))
* add signature white-to-transparent conversion filter for dark theme ([de3b05c](https://github.com/M4lmostoso/melo/commit/de3b05cbfad412547ab722d11aad7846fb86ddb7))
* add undo support for common email actions with customizable timeout window ([4070ca3](https://github.com/M4lmostoso/melo/commit/4070ca37c67613021313848cc5813eca133cda42))
* **contacts:** bottom cards accordion for contact sidebar ([1a6ec8e](https://github.com/M4lmostoso/melo/commit/1a6ec8ef00aa39af3a938b2319f9e0d580276708))
* **contacts:** contact sidebar header component and phone popover ([8c4767b](https://github.com/M4lmostoso/melo/commit/8c4767bb653fcacfb458cacdce0e2a15a49e6c82))
* **contacts:** import Google phones and organisations ([b05a75d](https://github.com/M4lmostoso/melo/commit/b05a75dbd9bfe71295bad5a63df15cb2e2187fa7))
* **contacts:** participants indexer and conversations query ([3ba30ac](https://github.com/M4lmostoso/melo/commit/3ba30ac8ab3f95512d446efc2c3785705b69ea7d))
* **contacts:** profile DB layer, manual-field protection, attachment search ([cd38584](https://github.com/M4lmostoso/melo/commit/cd38584e97a816547c166797097baa76f4bf81cd))
* **contacts:** profile extraction pipeline (signature phones + AI company/role) ([4ab220f](https://github.com/M4lmostoso/melo/commit/4ab220ffaa0bc82a5ed4cf2d2de8b41391451df1))
* **contacts:** signature block and phone extraction ([f7fbfe5](https://github.com/M4lmostoso/melo/commit/f7fbfe5267401af0648e7ebfd494d12ad80bc371))
* **contacts:** wire header and cards into contact sidebar ([1cb5689](https://github.com/M4lmostoso/melo/commit/1cb56896468cf458c7c000012bf8b20aad24a876))
* **db:** contact profile columns and message participants table ([da9a4d8](https://github.com/M4lmostoso/melo/commit/da9a4d8c6981456eea627c0175cfce55ef62dabe))
* extend automatic email filters to IMAP sync with notification silencing ([3ebbcf0](https://github.com/M4lmostoso/melo/commit/3ebbcf01d7d5be5b2c3cedbd42574ccc972d588b))
* **utils:** add titleCaseName for contact display names ([fb4fe68](https://github.com/M4lmostoso/melo/commit/fb4fe685bac583697f3f65d0ba1e4881e2d96d37))


### Bug Fixes

* **contact-sidebar:** remount per contact, removable phones, popover toggle ([c62998d](https://github.com/M4lmostoso/melo/commit/c62998d9b4426f33568c04630ebf8c098601ec61))
* **contacts:** card min-heights fit four full rows ([bbc6a54](https://github.com/M4lmostoso/melo/commit/bbc6a545c2524f78f18ece8d484ba14520086f20))
* **contacts:** cards fallback, pinned search inputs, i18n no-subject ([e5e67e0](https://github.com/M4lmostoso/melo/commit/e5e67e04a117ac1fd30c6668254f4710f60c560c))
* **contacts:** header Escape isolation, save error handling, add-phone in edit panel ([13dbd1d](https://github.com/M4lmostoso/melo/commit/13dbd1d9b5b2cb6b933a5f92174f467d24f5af2a))
* **contacts:** never clear profile data from a signature-less reply ([f3cb485](https://github.com/M4lmostoso/melo/commit/f3cb485bc89c58c8c7f388959889fe42eaaf0e30))
* **contacts:** participants index survives VACUUM, re-threading and deletes ([2e4b546](https://github.com/M4lmostoso/melo/commit/2e4b546ba8fbf45006c082ff8b2b9162b43c8595))
* **contacts:** sequence profile refresh after row read, re-read row after refresh ([4bd2838](https://github.com/M4lmostoso/melo/commit/4bd28387698d0a33534d71da37012b397fbe16e4))
* **contacts:** stop phone label leaking onto later numbers on the same line ([d0cef37](https://github.com/M4lmostoso/melo/commit/d0cef37d6ed2d72ec1c27e39888995a992396a09))
* **contacts:** two-phase signature query and non-rejecting refresh ([ec4227a](https://github.com/M4lmostoso/melo/commit/ec4227a31acb6249025aab5a314a7f8be4a3fddc))
* end snooze when applying labels mapped to IMAP folders ([4d3dcd0](https://github.com/M4lmostoso/melo/commit/4d3dcd0baf4230c332c93f28054c695d365681e6))
* ensure calendar attachments have proper .ics extension when forwarding ([a6c98a5](https://github.com/M4lmostoso/melo/commit/a6c98a536dd85e50e91fc01f40ef629eff60ddda))
* **utils:** keep initials, acronyms and mixed-case words in contact names ([31765b8](https://github.com/M4lmostoso/melo/commit/31765b8d1ad61eadf0607abdd2e8e816971fba57))

## [0.1.16](https://github.com/M4lmostoso/melo/compare/v0.1.15...v0.1.16) (2026-12-09)


### Features

* add AI failure monitor and notification banner ([5ffb8e0](https://github.com/M4lmostoso/melo/commit/5ffb8e0caed3da9abb149fc444e64f8b09aee0de))
* add calendar invite forwarding from event detail modal ([c199a9d](https://github.com/M4lmostoso/melo/commit/c199a9d1a983b77f49f840744a442fe6e2ea9dbd))
* add Mistral AI provider integration ([a2a41f7](https://github.com/M4lmostoso/melo/commit/a2a41f70bdbd3b83c3794122e55b2b09bb7ef686))
* add Mistral AI provider support ([a8b88e9](https://github.com/M4lmostoso/melo/commit/a8b88e9f7286491d06890cec45c30683c8b63298))
* add OpenRouter AI provider support ([b35d83f](https://github.com/M4lmostoso/melo/commit/b35d83f4aad353dc56a95caf19ea86302d0cdf4a))
* add Requesty AI provider integration and support ([f82a63f](https://github.com/M4lmostoso/melo/commit/f82a63fd80a88a31df92ca1f268475b2ec3cd4bd))
* persist and restore local draft attachments during autosave and undo send ([9bfcc93](https://github.com/M4lmostoso/melo/commit/9bfcc93d6d633086a2d4f3d05f233312d7604789))

## [0.1.15](https://github.com/M4lmostoso/melo/compare/v0.1.14...v0.1.15) (2026-12-03)


### Features

* add connection testing functionality for composer AI provider ([70929c4](https://github.com/M4lmostoso/melo/commit/70929c4932775d21af8f04222642e05c60eb4fb1))
* replace OpenRouter with Groq and NVIDIA NIM AI providers ([4be9528](https://github.com/M4lmostoso/melo/commit/4be952859ef00f0b8706bd2933fb597e00f85ebd))
* **ui:** add option to show thread labels in thread list ([2caf278](https://github.com/M4lmostoso/melo/commit/2caf278de46e124f62bfac165e1c1d29676ca336))


### Bug Fixes

* **composer:** forward quotes only the forwarded message, never the thread ([7ca7b35](https://github.com/M4lmostoso/melo/commit/7ca7b35ef423d00c10fb4c1e534fa713814e1ab9))
* set empty RUSTFLAGS in release workflow to prevent ring compilation error on macOS ([550bf5c](https://github.com/M4lmostoso/melo/commit/550bf5c814f552c901995f37bf50a5d8ff66cc79))
* update macOS application icon file ([bde0028](https://github.com/M4lmostoso/melo/commit/bde00283d604609ee32c657912e5c49904ff6c81))

## [0.1.14](https://github.com/M4lmostoso/melo/compare/v0.1.13...v0.1.14) (2026-11-12)


### Features

* add Kilo AI provider and live model catalog with rate-limiting support ([b7b3656](https://github.com/M4lmostoso/melo/commit/b7b365619f17b02e43da395fe12e06f2f3281889))
* add OpenRouter AI provider support ([28cc2be](https://github.com/M4lmostoso/melo/commit/28cc2be32929edb83b2abd5779431847818f54aa))


### Bug Fixes

* hide native window titles in overlay titlebar mode and add AI error logging ([dd9ae23](https://github.com/M4lmostoso/melo/commit/dd9ae23c754818bf937fe341f96487a44ba1d3ff))
* improve ai urgency scoring cache freshness, label filters, and openrouter gateway error handling ([4e3b15f](https://github.com/M4lmostoso/melo/commit/4e3b15fe781258e9a69ff53e923a89edc6bfbf35))
* prevent duplicate draft sync and drop server draft immediately on SMTP acceptance ([692ced8](https://github.com/M4lmostoso/melo/commit/692ced8cfbf7772a9f6c9d1c91dcd236fac22a41))
* restrict calendar invite archiving to inactive threads based on last message date ([182c6b3](https://github.com/M4lmostoso/melo/commit/182c6b339dcfff4f7f3f9e2829670617a451b879))

## [0.1.13](https://github.com/M4lmostoso/melo/compare/v0.1.12...v0.1.13) (2026-10-29)


### Features

* add in-app EML preview and parsing support ([634dc2d](https://github.com/M4lmostoso/melo/commit/634dc2dae475ebc7ea32023d08954f990a204e6a))
* add spam badge to message items based on database flag ([003bd3c](https://github.com/M4lmostoso/melo/commit/003bd3cd3ce1cfab188f144780790ab768ce554b))
* add support for parsing and displaying iCalendar METHOD:REPLY responses in CalendarInviteWidget ([62a5b79](https://github.com/M4lmostoso/melo/commit/62a5b7917e708fb4a04f17aaad1bb2ab14881fee))
* enhance unsubscribe manager with HTML body parsing and sender cleanup options ([2cf2670](https://github.com/M4lmostoso/melo/commit/2cf2670b0e41c0a67c5fed44374926b0284c4ae6))
* hand off scheduled emails to outgoing queue upon firing ([869d943](https://github.com/M4lmostoso/melo/commit/869d9432a6991950dd0da611e23c052fae705051))


### Bug Fixes

* disable macOS App Nap and webview background throttling for reliable sync ([665ea0b](https://github.com/M4lmostoso/melo/commit/665ea0b40a058e024c29e8cc65a370782ac06411))
* exclude draft messages from thread sorting and persist is_draft flag in database ([8a70c43](https://github.com/M4lmostoso/melo/commit/8a70c43a6e240641783d45ab712d82ca0b466073))
* normalize base64 image data and mime type to prevent duplicate inline parts ([f0993cc](https://github.com/M4lmostoso/melo/commit/f0993cc6aec988b132f3ac69bf00a2616d9e806c))

## [0.1.12](https://github.com/M4lmostoso/melo/compare/v0.1.11...v0.1.12) (2026-10-13)


### Features

* **contacts:** prioritize stored contact names in composer and chips ([66843fd](https://github.com/M4lmostoso/melo/commit/66843fd726823d5a9d45597e05a2241fd517fc6c))
* reverse message order in buildForwardQuote to place the forwarded message first ([a10f931](https://github.com/M4lmostoso/melo/commit/a10f9315d75a171b5e8d5cdcabaf523f398b6cfc))


### Bug Fixes

* **composer:** improve draft persistence and prevent accidental deletion ([5fbf32c](https://github.com/M4lmostoso/melo/commit/5fbf32ce7d6c7648e5319c1fb17d9fdefa6f4f44))
* **email:** prevent thread deletion and incorrect SENT labeling ([a66dcf6](https://github.com/M4lmostoso/melo/commit/a66dcf607a015261d201a892b68a03a2f9de3910))
* prevent skeleton flash on background refresh of empty email folders ([61cba2b](https://github.com/M4lmostoso/melo/commit/61cba2b64bb070ab779b81f0bd4f111a577b6e65))

## [0.1.11](https://github.com/M4lmostoso/melo/compare/v0.1.10...v0.1.11) (2026-09-23)


### Features

* **email:** improve recipient parsing and quote generation ([1adb46f](https://github.com/M4lmostoso/melo/commit/1adb46f3f5839f9cc43e387c7a4fd863390ffed5))
* **ui:** optimize PDF attachment preview using asset protocol ([d9527c8](https://github.com/M4lmostoso/melo/commit/d9527c87e399767e317c35df57bfbb74ee3b2090))


### Bug Fixes

* **email:** implement retry logic for server-side Sent folder filing ([3f4abda](https://github.com/M4lmostoso/melo/commit/3f4abdaf96b3827815b5bd5e18fd127fc659596f))
* **ui:** resolve window leak and visibility issues on close ([d3b9320](https://github.com/M4lmostoso/melo/commit/d3b9320e7e5a5000201a1baa933497a5de110528))
* **unsubscribe:** restore the whole unsubscribe surface on IMAP accounts ([e6474bd](https://github.com/M4lmostoso/melo/commit/e6474bd79693f632f4303c8dab1daf87775e0c9a))

## [0.1.10](https://github.com/M4lmostoso/melo/compare/v0.1.9...v0.1.10) (2026-09-11)


### Features

* implement extractMeetingUrl and fix ICS line unfolding to handle LF-folded conference links ([32f1f19](https://github.com/M4lmostoso/melo/commit/32f1f193453bb1e198c81237a27f5d17228cbf5f))
* implement single-flight whole-message fetching to deduplicate concurrent IMAP requests ([a66c1d0](https://github.com/M4lmostoso/melo/commit/a66c1d0f3e90528a68619de4bed8100f7349e76d))
* introduce unconfirmed send tracking with database migration and UI warning for undelivered messages ([07c04f8](https://github.com/M4lmostoso/melo/commit/07c04f8f7e1285d1e23e5d2809343cad58902ae9))


### Bug Fixes

* decode MIME headers, correctly parse body, and prevent draft autosave from overwriting existing thread aggregates ([d320f6f](https://github.com/M4lmostoso/melo/commit/d320f6f0a88bfed9b76aa0727f3c33cde193c373))
* decode RFC 2047 headers and Content-Transfer-Encoding bodies for locally-parsed sent emails ([0ecc013](https://github.com/M4lmostoso/melo/commit/0ecc013b1e7b8ee796dcc0e19a96a82b57af45b0))
* extend IMAP FETCH timeouts and add error notifications for partial attachment downloads ([01a644e](https://github.com/M4lmostoso/melo/commit/01a644efcda7b558750341d3ac4129ee51768894))
* remove draft from local database immediately upon send hand-off to prevent UI duplication ([d68d9f9](https://github.com/M4lmostoso/melo/commit/d68d9f97973c8441ca32b12fc624eb437815ebc2))

## [0.1.9](https://github.com/M4lmostoso/melo/compare/v0.1.8...v0.1.9) (2026-09-01)


### Features

* add persistence recovery for sent email copies and implement webview-to-file log forwarding ([ca6fad7](https://github.com/M4lmostoso/melo/commit/ca6fad76c373820776ccc8d58240c8dc464e2545))
* add startup breadcrumb logging and a watchdog to prevent splash screen hangs during initialization ([ef527de](https://github.com/M4lmostoso/melo/commit/ef527de1beca9193b994ba0b8a234f70043eb2be))
* implement FTS5 search with diacritics folding, weighted BM25 ranking, and the "in:" operator. ([4dea71e](https://github.com/M4lmostoso/melo/commit/4dea71ed3da24f4472d3243a38d02686cd016657))


### Bug Fixes

* **ci:** run FTS tests on a runtime that has node:sqlite, drop stray diagnostic file ([6cdd1ff](https://github.com/M4lmostoso/melo/commit/6cdd1ffcafd541e25589291fa623bf8bdd0018c5))
* ensure proper navigation and state cleanup when removing the currently viewed thread ([3001650](https://github.com/M4lmostoso/melo/commit/300165053b0c30a7b246b3c5b3d80bb3f865d95b))
* improve email RFC compliance by base64-encoding bodies, sanitizing headers, and implementing line folding to satisfy Exchange constraints ([325ef4f](https://github.com/M4lmostoso/melo/commit/325ef4f05785808d8419a1e7157210e14b2cc9fd))

## [0.1.8](https://github.com/M4lmostoso/melo/compare/v0.1.7...v0.1.8) (2026-08-24)


### Features

* apply temporal decay to urgency scores in email list and search results ([61a06be](https://github.com/M4lmostoso/melo/commit/61a06be392ebee9eebbe0633d41fb7c1b5b03681))
* implement fuzzy citation resolution in AI search responses to improve marker mapping and link identification ([e12bc75](https://github.com/M4lmostoso/melo/commit/e12bc754d38c7b7a2ef3e0493d93aecb74436ba6))
* implement proactive IMAP range search sanity probing to detect broken servers and optimize delta checks ([19d6ddb](https://github.com/M4lmostoso/melo/commit/19d6ddbd00de8e9d5433c47bf4ca8af77b072dac))
* implement send-retry guard to prevent duplicate deliveries by checking if Message-ID exists on server before retrying failed sends ([014d788](https://github.com/M4lmostoso/melo/commit/014d788b7094fdb358d844f3cd4b44a5a9959bd7))


### Bug Fixes

* attribute new tasks to the default account in unified mode instead of failing silently ([5e51fe7](https://github.com/M4lmostoso/melo/commit/5e51fe745b667f7af64915556b851f7dbd4ea2b8))
* update thread stats after draft deletion and synchronization to ensure accurate list display ([57ce100](https://github.com/M4lmostoso/melo/commit/57ce100df1f3fc0c7c36a8835e6d0fb7eb8efb7b))

## [0.1.7](https://github.com/M4lmostoso/melo/compare/v0.1.6...v0.1.7) (2026-08-07)


### Features

* add raw-TCP fetch for accurate message retrieval and constrain selection actions to visible thread list. ([80c13b1](https://github.com/M4lmostoso/melo/commit/80c13b1fb7248c258fc82842c17316eb951d76a4))
* add scheduling state, error handling, and optimized asynchronous draft cleanup in composer ([3141cf6](https://github.com/M4lmostoso/melo/commit/3141cf6e0fa9d4d48b9e2a7f2101d5ac36a2c923))
* batch emptyTrash operations and add progress tracking for bulk actions ([a60d9d4](https://github.com/M4lmostoso/melo/commit/a60d9d4298ed1fcff3874cc3b7783351b17bef98))
* implement IMAP cross-account move with INTERNALDATE preservation and correct folder mapping resolution ([79f7173](https://github.com/M4lmostoso/melo/commit/79f7173e1d151e69c33dc0dd5d518d36f2f73874))
* implement macOS-style multi-select range logic in threadStore and update UI components accordingly ([d87cb1b](https://github.com/M4lmostoso/melo/commit/d87cb1b3cbcd78a3fd8d013dc0c0ca4c9597082c))
* implement progress tracking and UI for cross-account thread transfers ([8b6f798](https://github.com/M4lmostoso/melo/commit/8b6f798678089b78c9620c1371433ed1f874d564))
* implement stable synthetic Message-IDs, backfill legacy data, and harden IMAP/deletion safety logic ([e7c72b4](https://github.com/M4lmostoso/melo/commit/e7c72b4dd289e38e24feee5e5ea905728eaf6650))
* resolve IMAP target folder from carried-over labels during cross-account moves ([8b79c05](https://github.com/M4lmostoso/melo/commit/8b79c051b69904f47a28b6c1f0768e78820f3198))
* support concurrent cross-account transfers by tracking multiple progress items in the store and UI ([8097add](https://github.com/M4lmostoso/melo/commit/8097add5dbb841b60a85576af15a6913327af9a2))


### Bug Fixes

* filter out cancelled events from UI range queries while allowing sync reconciliation to clean them up ([9991c0f](https://github.com/M4lmostoso/melo/commit/9991c0f86bd45b0c655d27002eadf5fa6d6fdc43))
* improve folder reconciliation safety with STATUS confirmation and implement trash restoration logic for synced messages ([cce1d63](https://github.com/M4lmostoso/melo/commit/cce1d63fd7d0535751e991fb0fd479023bbf47e0))
* schedule post-send syncs to proactively clean up phantom drafts created by race-conditioned autosave appends ([16303c6](https://github.com/M4lmostoso/melo/commit/16303c6943bab5061b4188b1b46f0db7c16395ee))

## [0.1.6](https://github.com/M4lmostoso/melo/compare/v0.1.5...v0.1.6) (2026-07-23)


### Features

* add debounce to preview closure and implement optimistic sync state for mail refresh ([bb58303](https://github.com/M4lmostoso/melo/commit/bb58303e14febd8074ff63897993c3e5f4cfdd0c))
* allow opening paths in attachment_cache directory ([6c40b8b](https://github.com/M4lmostoso/melo/commit/6c40b8bda4c7d3e74223a7521e28729cf29f86af))
* implement draft kill-list to prevent phantom re-import of deleted drafts on servers renumbering UIDs ([edc337a](https://github.com/M4lmostoso/melo/commit/edc337ac8ca70ee27b01a5747e2cf1de10619183))
* implement NULL-coords adoption to allow immediate local storage of sent messages when IMAP APPEND returns no UID ([c9b4af6](https://github.com/M4lmostoso/melo/commit/c9b4af6eb6297763f3d752e472ae8bf2e7b96d2f))
* implement plain-text quote parsing and refine attribution regex to prevent over-matching container elements. ([9fc1f02](https://github.com/M4lmostoso/melo/commit/9fc1f02a249e0a2df4588d2fec9f68d20aa11fcc))
* improve reply recipient logic to target original participants when replying to self-sent messages ([41dcde6](https://github.com/M4lmostoso/melo/commit/41dcde6c6def92109fcc4a0f627a86a99bf60118))
* improve undo-send reliability with status-aware cancellation, dynamic countdowns, and robust Message-ID sanitization. ([9db9eed](https://github.com/M4lmostoso/melo/commit/9db9eed626fba8810224844967653b09e61d5e18))
* introduce dedicated WebviewWindow for attachment previews with Quick Look-style keyboard interaction ([0f322b8](https://github.com/M4lmostoso/melo/commit/0f322b88010a8bc9c564d0f06854da742ccc237c))
* prevent phantom drafts by pre-killing in-flight IMAP APPEND operations during composer closure ([2cdbfbb](https://github.com/M4lmostoso/melo/commit/2cdbfbb0827de4a4f099a92456a9eee0aceeb961))


### Bug Fixes

* exclude trashed and spam messages from thread read state and UNREAD label calculation ([41b7aaf](https://github.com/M4lmostoso/melo/commit/41b7aaf31c7e44571336b3012684e3e37e4a77f2))
* prevent mass mail deletion during suspected UID renumbering events in imapSync ([de490a7](https://github.com/M4lmostoso/melo/commit/de490a752ea5308fecb9b4afb07746b9041f5f57))
* prevent sync status clobbering by checking for other active account syncs before updating UI ([0527ef9](https://github.com/M4lmostoso/melo/commit/0527ef94e5d414fa095eb177b06c0f0f4ae548c2))
* recompute source thread stats and update unread status after merging messages ([7c2edfe](https://github.com/M4lmostoso/melo/commit/7c2edfe7fec8e929b635ca04da1e4a4f9a9071ee))


### Performance Improvements

* optimize email body parsing by replacing range-based DOM text scanning with a TreeWalker and eliminating recursive HTML serialization during quote collapsing. ([003d51e](https://github.com/M4lmostoso/melo/commit/003d51e5f32a5b97d4e0d5639f7bde3a5dfe4e45))

## [0.1.5](https://github.com/M4lmostoso/melo/compare/v0.1.4...v0.1.5) (2026-07-14)


### Features

* add forward capability via full composer and include default account in search fallback logic ([3302212](https://github.com/M4lmostoso/melo/commit/3302212b6ef4303cea9e6c29086c0c05d1d7195b))
* add Tiptap table extensions to QuoteEditor and verify with tests ([0620392](https://github.com/M4lmostoso/melo/commit/0620392053a2cda219c32e85beadf1b303d35e8b))
* ensure sticky color applies to raw text insertions while respecting pastes and undo history ([a6c40b9](https://github.com/M4lmostoso/melo/commit/a6c40b97ee7ff2ada91bba95c6bc639cee588074))
* implement calendar UI refresh event and filter Exchange busy-free ghost events ([3ab60e3](https://github.com/M4lmostoso/melo/commit/3ab60e326ae31c9491e1be6104847b6adf5031f1))
* implement multi-account RAG search and initialize background embedding backfill on model changes ([47e057e](https://github.com/M4lmostoso/melo/commit/47e057e8e9ec4f27a1137403d5a62f86d50d6b21))
* implement QuoteEditor component with sticky text color functionality and add quote editing toggle to Composer ([ba2ae61](https://github.com/M4lmostoso/melo/commit/ba2ae61cf291f6005dbf0edf931834ec9ec37400))
* introduce default account support and implement mid-draft account switching with draft discarding to prevent ghost drafts ([e745ab7](https://github.com/M4lmostoso/melo/commit/e745ab7fa8ac8f8a1a5accd5e54296e2982d7861))
* trigger urgency reputation backfill during sync to process replies from external clients ([15e0208](https://github.com/M4lmostoso/melo/commit/15e02082ab40799dcb82364d4cf6cc764223281d))


### Bug Fixes

* calculate label-specific unread counts based on message state rather than thread-level flags to prevent phantom counts in Trash ([d70488f](https://github.com/M4lmostoso/melo/commit/d70488f027fe0944594e02cf10a4c3a0acbc73be))
* ensure thread flags are atomically reconciled upon message deletion and update unread count queries to be message-based instead of flag-based. ([bd2e295](https://github.com/M4lmostoso/melo/commit/bd2e2958752308faf6b373cec40b47238357eaa7))
* improve thread scroll positioning by clamping to bottom for short content and adding a resize settle timer ([e36332c](https://github.com/M4lmostoso/melo/commit/e36332c569f4c4faa633d3c9fad013c10b644f05))
* prevent duplicate message insertion by normalizing Message-IDs and tracking IDs across sync batches ([67d9539](https://github.com/M4lmostoso/melo/commit/67d95399a76b90f1c201783a5788b142adfba9c4))
* resolve context menu targets against search results to ensure thread availability when searching ([99e2aed](https://github.com/M4lmostoso/melo/commit/99e2aede66aeb353a15a6711ea19cdc2de109a84))
* resolve draft status synchronization and prevent search interruption during thread refreshes ([9807c6f](https://github.com/M4lmostoso/melo/commit/9807c6f3fc38a042db4ecd6f42d28d71f3ea2a0d))

## [0.1.4](https://github.com/M4lmostoso/melo/compare/v0.1.3...v0.1.4) (2026-07-08)


### Features

* add customizable application font family settings and persistent state management ([9303a92](https://github.com/M4lmostoso/melo/commit/9303a9250d8504c552f72f35894acc4bfc64488a))
* add database maintenance settings tab, background auto-optimization, and improve thread grouping logic by validating conversation markers ([4895f02](https://github.com/M4lmostoso/melo/commit/4895f023c9a756c27225abfc1e2f9b89bf35e23f))
* add is_trashed column to message database schema and update insert/upsert logic ([0dff66d](https://github.com/M4lmostoso/melo/commit/0dff66df2489189825dc4c2230d61cf300f16e68))
* auto-reload messages in ThreadView when background sync completes ([9e6773e](https://github.com/M4lmostoso/melo/commit/9e6773e0b13ded6815c94c8c2738ba875f3cde90))
* optimize attachment and CID image fetching by implementing batch downloading via single IMAP body stream ([c924758](https://github.com/M4lmostoso/melo/commit/c924758b8ec55a3769edb78b7ad318e906ceabdb))
* optimize attachment downloads with message-level batch expansion and concurrent fetch throttling ([45149e8](https://github.com/M4lmostoso/melo/commit/45149e8bba0dd4f8b37d7c48d08958a518065332))


### Bug Fixes

* ensure reliable \Seen flag application, improve From header formatting, include CID parts as attachments, and include display names in address suggestions ([ecccbef](https://github.com/M4lmostoso/melo/commit/ecccbef8185c25f3fc7565b16ebe09a5b30c12b0))
* ensure sync completion event triggers UI refresh even when delta counters are zero ([9eac270](https://github.com/M4lmostoso/melo/commit/9eac2709253a6ada7db3457987846a3cda12af52))
* improve imap sync stability by increasing fetch timeouts, ensuring thread stats consistency, and preventing duplicate UID ping-pong via monotonic updates and skip-listing. ([e26a8b8](https://github.com/M4lmostoso/melo/commit/e26a8b81c35f46b312d05bd781eda2caaddcd4ea))
* use Tauri HTTP plugin for connectivity probe to bypass webview CORS restrictions ([c625197](https://github.com/M4lmostoso/melo/commit/c62519744c4111bd6864561614461dd7f67b4f33))

## [0.1.3](https://github.com/M4lmostoso/melo/compare/v0.1.2...v0.1.3) (2026-07-03)


### Features

* add deep-link thread fetching and implement robust reply-all recipient parsing ([c6e35e6](https://github.com/M4lmostoso/melo/commit/c6e35e6bf835645006acc3724007b7cf0d067770))
* add pre-send warning when sending to a domain from an unusual account ([472f88a](https://github.com/M4lmostoso/melo/commit/472f88a11abdda50f25a38985d670e6d9c746408))
* implement robust SMTP timeouts, atomic DB batch operations, and OAuth re-authentication monitoring with improved error recovery. ([a0dd2fd](https://github.com/M4lmostoso/melo/commit/a0dd2fda21f2e08c06fb9d82faf973ca14536d6c))
* implement skipped message management with sidebar warnings, configuration, and a UI for ignoring or restoring unfetchable UIDs ([b7a2329](https://github.com/M4lmostoso/melo/commit/b7a2329536d27af0d8900b0a23c2dde0ec940fd6))


### Bug Fixes

* navigate back when the last viewed thread is removed to prevent stale state ([f58c66e](https://github.com/M4lmostoso/melo/commit/f58c66e4418fa8da4d657e25b7d24eb8e9059c2e))
* render ContextMenu via portal to fix positioning and resolve thread read-state logic to correctly handle trashed messages ([4c11166](https://github.com/M4lmostoso/melo/commit/4c11166733871ebfc53c0768d6f3b4dc652c72ab))
* strip base64 padding in decoder and trigger immediate sync after cross-account moves ([a65b57a](https://github.com/M4lmostoso/melo/commit/a65b57ab69d6947c62158269147da181d90a6e4c))

## [0.1.2](https://github.com/M4lmostoso/melo/compare/v0.1.1...v0.1.2) (2026-07-01)


### Features

* configurable, user-visible skip-list for unfetchable IMAP messages ([a14c5f2](https://github.com/M4lmostoso/melo/commit/a14c5f26cc50c06ad7ec1680c8887de0a141c195))
* self-healing periodic IMAP reconcile so sync can't silently drift ([2753829](https://github.com/M4lmostoso/melo/commit/275382989ee79d768be31e0f8a5967d2c994b5ea))
* surface per-account sync health so failures aren't silent ([52f2f05](https://github.com/M4lmostoso/melo/commit/52f2f050a44a7e566c1faed7623af95f07eb2ef2))


### Bug Fixes

* add total wall-clock timeout to raw IMAP fetch ([9373e7c](https://github.com/M4lmostoso/melo/commit/9373e7cb782c1f2cb0e7a31c239b5bc2ee7a0899))
* handle unfetchable message errors by skipping poison UIDs and adding idle timeouts to literal reads ([b49cebc](https://github.com/M4lmostoso/melo/commit/b49cebc41746a96447e65cd46be0bd38098988d7))
* reliable raw-connection UID SEARCH for DavMail/Exchange enumeration ([8be75fc](https://github.com/M4lmostoso/melo/commit/8be75fcb0668fb3bd21d790a542b84faa313c86b))
* sync accounts concurrently so one stuck account can't block others ([0b06d7e](https://github.com/M4lmostoso/melo/commit/0b06d7ef4ad3ed7612b3d48973ce4bf7da92bbe3))

## [0.1.1](https://github.com/M4lmostoso/melo/compare/v0.1.0...v0.1.1) (2026-06-30)


### Features

* add release-please workflow for automated versioning and changelog management ([acf1c0d](https://github.com/M4lmostoso/melo/commit/acf1c0df3e0a9f9b33835485af8587b09faecaf6))
* implement automated draft cleanup for successful retried sendMessage operations ([2d6a2e3](https://github.com/M4lmostoso/melo/commit/2d6a2e34b1fbf099c3bda39bd1fa3496e554b1b6))
* implement batch attachment downloads with de-duplication and progress tracking ([007d900](https://github.com/M4lmostoso/melo/commit/007d900005c1715fc0bf2d48a2af1c6ebbe63d2d))
* implement CalDAV PUT/update logic, sync IMAP/CalDAV credentials, and add calendar reminder background checks. ([8a6ff5d](https://github.com/M4lmostoso/melo/commit/8a6ff5de4c41d46558b2c047a735341943407e17))


### Bug Fixes

* drop component prefix from release-please tags so v0.1.0 is detected ([074c739](https://github.com/M4lmostoso/melo/commit/074c739f743fc4bd531ec7a3be679427a6b2d561))
* improve calendar deduplication, add in-app reminder toasts, and hash long attachment paths ([094f060](https://github.com/M4lmostoso/melo/commit/094f060f141c7a24ef6e2fa39fe3bb3532ad3512))
* skip CLA check on maintainer's own PRs ([430eaff](https://github.com/M4lmostoso/melo/commit/430eaff87369e558b460ab8d6941a9628b6589a5))
* store CLA signatures on dedicated unprotected branch ([6bac3a7](https://github.com/M4lmostoso/melo/commit/6bac3a77ffcab7c14561cbaee1333662fbfcc3d3))
* update calendar reminder window to handle missed events, replace callback with window events, and improve notification resilience ([b2d2d0f](https://github.com/M4lmostoso/melo/commit/b2d2d0f1f8b995a9c89bd631620399224f556524))

## [Melo 0.1.0] — In development

All work described in this section took place in the Melo fork, spread across 230+ commits on top of the Velo 0.4.21 base.

---

### Branding & Identity

- New app and tray icons, including native dark/light mode on macOS via template icon
- Redesigned splash screen with updated palette and skeleton loading animation
- Removed all upstream CI/CD release workflows; version reset to 0.1.0
- **Minimal CI** — GitHub Actions workflow runs type-check + the full test suite on every pull request

---

### Email & IMAP Sync

- **PEC (Certified Email) support** — detection of Italian PEC accounts with a dedicated certified-receipt (Ricevute) folder, automatic receipt reconciliation during IMAP sync, and receipt filtering
- **iCloud Mail support** with dedicated connection rate-limiting and app-specific password warnings
- **IMAP IDLE** — real-time background sync without polling; UI management tabs
- **IMAP session pool** — connection pool with frontend concurrency limits to optimize attachment fetching and database performance
- **Fragmented thread reconciliation** — `reconcileFragmentedThreads` unifies split threads during IMAP sync
- **Tombstone for deleted UIDs** — `deleted_imap_uids` table prevents re-importing deleted messages
- **IMAP message deduplication** — external reconciliation with UID updates for duplicate messages
- **IMAP drafts with synchronous tombstones** — reliable local deletion on composer close
- **Separate SMTP credentials** — distinct SMTP username/password from IMAP; login string sanitization
- **SINCE-date fallback for delta sync** — compatibility with DavMail/Exchange servers that don't support UID ranges
- **Stale state guarding** — protection against stale thread loads during list updates
- **Thread sync on reply** — thread reloaded from server after sending a reply
- Support for `imap_username` credentials separate from the email address as login
- Automatic repair of migration 26 if the `deleted_imap_uids` table is missing
- Batch retry and improved duplicate label handling in IMAP
- IMAP flag synchronization with granular read-state tracking

---

### Composer

- **Pre-send validation** — warns about a missing subject or a forgotten attachment (e.g. "see attached" with no file) before the message goes out
- **Font toolbar** — font family, size, and color picker directly in the composer toolbar
- **AI Sidebar in composer** — integrated AI chat interface for writing assistance
- **Account switcher** — switch accounts in the modal composer without reopening the window
- **Context-aware account selection** — composer opens pre-set to the correct account based on context (search, shortcuts)
- **Conversation history in AI** — AI providers receive the full thread history for more contextual replies
- **BlockStyle TipTap extension** — preserves inline block styling in the rich text editor
- **RFC 2822 References header** — support for References/In-Reply-To thread headers in composer and reply flows
- **Subject-based thread merging** — unifies threads by subject when References headers are missing
- **Quoting aware** — quoted HTML passed as URL parameter for composer initialization; quoting support in pop-out windows
- **Drafts in SQLite** — draft persistence in the database instead of localStorage for cross-window availability
- **Auto-save on window close** — drafts are automatically saved when the composer window closes
- Configurable default font family and size in settings
- Signature correctly placed before quoted text in reply/forward
- Proper composer state reset on fresh compose
- Email sending delegated to the main window; reply keyboard shortcut enabled in pop-out windows

---

### Artificial Intelligence

- **Urgency scoring** — scoring pipeline with temporal decay, legal sender detection, follow-up identification, and disclaimer sanitization
- **Automatic backfill** of urgency scores for existing threads
- **AI Answer Panel (Ask My Inbox)** — answer panel with citations and navigation to cited threads; textarea in SearchBar
- **Hybrid FTS + vector RAG** — search with Reciprocal Rank Fusion in Rust; manual re-indexing from settings; aggregated progress indicator; automatic backfill resume after sync
- **AI phishing arbitration** — AI-assisted adjudication layered on top of the heuristic phishing rules to reduce false positives
- **AI Smart Labels** — automatic content-based labeling for threads
- **AI Urgency Decay** — sender reputation and configurable "heat extinction"
- **SOUL.md** — configurable AI personality via Markdown file with settings UI and file monitoring
- **Semantic result merging** — semantic unification of results with citations in threads
- Urgency scoring prompts now return rationales explaining each score
- Thread context and past user replies injected into the AI prompt for personalization
- Task extraction from emails with multi-task support and target language injection into the prompt

---

### Task Manager

- **Email–task linking** — link an email to a task from a dedicated UI; the active account follows the linked thread on navigation
- **Task panel** integrated in the sidebar with tags and deadline tracking
- **TasksDayPanel** — weekly scheduling view for daily tasks
- **AI task extraction** — automatic task extraction from emails with sidebar grouping
- **Inline editing** of tasks directly in the list
- **Configurable retention** — task retention period setting in preferences
- **Account-based badges** — per-account task counters in the system tray and sidebar
- **Unified inbox mode** for tasks with updated route navigation
- Active account updated when navigating to a thread linked to a task
- Task badges periodically refreshed and auto-updated after mutations

---

### Calendar

- **Sync reconciliation** — local calendar state reconciled against the server so events deleted or moved remotely are dropped locally
- **CalDAV synchronization** — calendar metadata, colors, events, and invite responses
- **Unified view** — aggregation of events and calendars across all accounts
- **Client-side RRULE expansion** — recurring event expansion on the client for CalDAV providers that lack native support
- **Meeting join buttons** — "Join" buttons with URL parsing for Zoom/Meet/Teams links in event views
- **Interactive month picker** — quick month selection in the calendar toolbar
- **Auto-scroll to current time** with a visual time indicator in WeekView
- **Dynamic event colors** — color coding per calendar in all views
- **Background reminders** — desktop notifications for upcoming events
- Respond to calendar invites directly from the attachment in email
- **Automatic pruning** of accepted/expired calendar invites
- **Calendar smart folder** for quick navigation to events
- Full localization of calendar headers, titles, and time formatting
- Week layout with absolute event positioning and correct Monday-first logic
- Correct end-time calculation for all-day events

---

### Search & Contacts

- **Contact autocomplete in SearchBar** — auto-complete suggestions for senders/recipients in the search bar
- **Batched DB queries** — optimized database queries for search with direct result hydration into the thread store
- **Contact display name caching** — dedicated store for caching display names across UI components
- **Google Contacts sync** — Google Contacts synchronization for Gmail accounts
- **Contact sidebar** — contact panel updated based on the selected message sender
- Detailed sender contact information stored in threads with name parsing in the UI
- Frequency-ranked contact autocomplete in the composer

---

### Accounts & Multi-account

- **Multi-account with labels** — optional label field for custom account identification
- **Unified view** — cross-account inbox and folders with global account settings
- **Drag-and-drop ordering** — drag-and-drop reordering of mail accounts in settings
- **Account creation flow** — add account flow integrated in the settings page
- **Per-account sync status indicators** — visual badges per account in the sidebar
- **Account colors** — derived from account object properties instead of email hashing
- **Cross-account smart folders** — saved searches that aggregate data across all global accounts
- **Unified cross-account labels** — shared folder support across multiple accounts
- Global aggregated unread counters per account in the sidebar and tray

---

### UI & Design

- **Catppuccin Mocha palette** — dark mode redesign with Zed/Catppuccin Mocha colors
- **Theme overhaul** — new color palette definitions, global styles, and updated 8 accent presets
- **Swipe-to-action** — swipe gestures to archive/delete threads via pointer and trackpad, with scrollTracker to prevent accidental gestures
- **SwipeableThreadCard** — thread card component with built-in swipe support
- **Sound effects** — configurable sound effects system with notification and action triggers
- **Unread message indicator** — visual badge in MessageItem components
- **Attachment icon** on thread cards in the email list
- **Office document preview** — Word/Excel/PowerPoint preview directly in-app
- **Local file preview modal** — modal for previewing local files
- **Empty state illustrations** — illustrations for empty views
- **Floating sync pill** — sync status bar converted to a floating pill in the bottom-right corner
- **ContactChip hover cards** — contact preview cards on hover, with navigation to a focused contact sidebar
- **Manual mail sync button** in the macOS sidebar for on-demand sync
- **Multi-select attachments** — multi-select with drag-and-drop and native app integration
- **Native macOS traffic lights** — semaphore buttons in the sidebar for native window control
- **Window dragging** — `data-tauri-drag-region` on the main layout and fullpage composer
- **Print email** — printing with threading, signatures, dedicated CSS print styles, and dynamic document title
- **Per-message action support** — contextual actions for individual messages in a thread
- Skeleton animation on loading (replaces loading text)
- Auto-scroll to selected thread with ResizeObserver; concurrency control in EmailList loading
- Auto-advance to next thread after removal actions
- Visual highlight for spam threads with dimmed red background

---

### Scheduled Emails

- **Scheduled emails view** — dedicated panel with list and detail views for outgoing scheduled emails
- **Context menu** on the scheduled list with multi-action support and attachments
- **Cross-window sync** of scheduled emails via Tauri events
- **Multi-account bulk actions** for spam/trash

---

### Outgoing Queue

- **Outgoing view** — sidebar section with persistent and in-memory tracking of outgoing emails
- **Failed send queue** — dedicated view for failed messages with retry support
- **Edit queued emails** — modify outgoing messages before they send; in-flight items shown in the queue view

---

### Internationalization (i18n)

- **Full i18n refactor** — replaced all hardcoded strings with `t()` calls across 71+ components
- **Italian locale** (`it-IT.json`) — full Italian translation of the interface
- **Multi-language email headers** — forward/reply headers localized based on account language
- Localization of sidebar, smart folders, labels, shortcuts, and all main components

---

### Security & Privacy

- **Production log stripping** — `console.log`/`console.debug` removed from release builds (warnings/errors kept) to avoid console noise and incidental data exposure
- **Nonce-based message verification** — iframe message verification with nonce to resolve WKWebView issues
- **iframe srcdoc** — migration from `blob:` URLs to `srcdoc` in EmailRenderer for improved security
- **postMessage link handling** — secure iframe link handling via postMessage with sandbox restriction
- CSP fix for inline scripts and stable iframe height calculation
- Improved remote image detection in CSS

---

### Performance

- **jemalloc** — optimized memory allocation for sync operations
- **Lazy body fetching** — lazy message body retrieval with backpressure via semaphores
- **Body caching** — local cache of email bodies to reduce server requests
- **Attachment disk caching** — on-disk attachment cache with optimized memory management
- **Raw TCP attachment fetching** — bypasses IMAP parser hangs with a fallback discovery path for legacy messages
- **Batched IMAP CID resolution** — batch CID image resolution on the Rust side to reduce memory footprint
- **Batched DB queries** — batch database queries for search and thread loading
- ResizeObserver for frame height calculation (avoids layout thrashing)
- Removed `MAX_THREAD_STORE_SIZE` limit for email list pagination

---

### Notable Bug Fixes (Melo)

- Prevent duplicate IMAP draft deletions and ensure sidebar badge refresh
- Exclude drafts from unread counters and thread message counts
- Reply-all with correct recipient filtering and multi-account support
- Restore trashed items to the correct thread
- Sync local state with server by removing orphaned messages
- Fix race conditions in thread loading during list updates
- Correct read state by overriding stale Gmail API data with History API events
- Prevent skeleton flash in the Outgoing view
- Proper iframe height handling on WKWebView
- Fix unread count calculation for smart folders in global mode
- Resolve over-trashing of Gmail threads — migration for orphaned messages plus an automatic re-sync when a thread fails to load

---

## Foundation inherited from Velo 0.4.21

Velo 0.4.21 already provided: multi-account Gmail/Outlook/IMAP with OAuth2 PKCE, JWZ threading, full-text search with Gmail-style operators, command palette, AI-categorized split inbox, TipTap rich text editor with undo send/schedule send/auto-save draft, multiple signatures, templates, smart folders, snooze, filters, follow-up reminders, one-click unsubscribe, newsletter bundling, quick steps, five AI providers (Claude/OpenAI/Gemini/Ollama/Copilot), Google Calendar, glassmorphism design with dark/light theme and 8 accent presets, resizable reading pane, customizable keyboard shortcuts, OAuth PKCE without a backend, AES-256-GCM encryption, phishing detection, DOMPurify sandbox, tray badge, auto-update, and cross-platform distribution (Windows/macOS/Linux).
