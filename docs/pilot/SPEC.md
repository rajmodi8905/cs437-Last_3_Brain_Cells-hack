# Pilot specification: account Auto-sync

These statements cover Auto-sync, the optional account and cloud library, and the server behind it. The root `SPEC.md` (S1 to S17) has its own tests, which must keep passing; nothing here replaces them. A statement is green only when its test runs against real behavior. Emulators and test identities are allowed during development, but hosted claims (P13, P14, and HTTPS and Google sign-in in P16) need a real server and real signed-in browsers. The Azure server they were first checked on ended on 6 December 2026.

The wire format, states and limits referred to below are defined in [protocol.md](protocol.md). Machine-checkable types live in `pilot/contract/`.

### P01 — Local only stays local

**Statement:** In Local only mode the app never initializes sign-in, never polls a sync endpoint and never sends library originals, titles, extracted text, embeddings or queries to the pilot API.

**Test:** Run save, process, search and open in Local only mode with request monitoring; assert zero requests to the pilot API and identity origins, and that existing documented model and webpage requests are unchanged. `pilot/tests/several-tabs.test.ts` chooses Local only in one tab, and asserts that the other open tab asks nothing more either.

### P02 — Sync only after explicit opt-in

**Statement:** Nothing is uploaded until the user has signed in and explicitly included a library. Signing in alone uploads nothing, and an existing local library is never included silently.

**Test:** Sign in without including a library and assert no upload operations; include it and assert uploads start only for the included items.

### P03 — Owner isolation

**Statement:** A vault is reachable only with a valid session for its owner. The server derives ownership from the verified identity (Google subject of a verified `@iitgn.ac.in` Workspace account), never from a client-supplied field.

**Test:** User A reads and writes its vault; user B, an expired or wrongly signed token, a non-IITGN or unverified email, an anonymous identity, a guessed item ID and an edited ownership field are each rejected.

### P04 — Exact original sync

**Statement:** A synced original arrives on another device byte-for-byte identical, with the same SHA-256, length, MIME type, kind, title, capture time and source URL.

**Test:** Upload a known PDF from client A; download it on client B and compare hash, length and metadata to the source.

### P05 — Versioned index sync

**Statement:** An index bundle is accepted and used only if it matches the item's current original hash, search-metadata digest and the exact index version, and every vector is finite, normalized and 768-dimensional.

**Test:** Publish a valid bundle and confirm it is current; publish bundles with a stale original hash, wrong index version, wrong dimension, non-finite values or a digest mismatch and confirm each is rejected without replacing the valid state.

### P06 — Search the cloud catalogue locally

**Statement:** A second device searches synced items with its own local query model and the existing ranking policy, and each result keeps its page or time provenance. No query text leaves the device.

**Test:** On client B, without downloading the original, a natural-language query returns client A's PDF at the correct page; request monitoring shows no query sent to any server.

### P07 — Selective offline originals

**Statement:** Keep offline downloads and verifies an original and keeps it available offline; Remove download deletes only the local copy and never deletes the account document. Kept items also open while the server is starting or failing, and syncing goes on by itself once it is back.

**Test:** Keep an item offline, go offline and open it; Remove download, confirm the catalogue entry and index remain and that no delete operation was sent. `pilot/tests/several-tabs.test.ts` starts the app while the server cannot be reached, answers with errors or is slow, and `pilot/tests/auto-sync-screen.test.ts` asserts that Settings lists the kept items then.

### P08 — Idempotent, resumable upload

**Statement:** Retrying an upload or completion with the same operation ID never creates a duplicate item, and an interrupted upload resumes without corrupting the stored original. When the answer to a change is lost, the device goes by what the server lists, so nothing is there twice and later changes on either side still apply. An item takes up the quota once, however often its upload starts over. What waits to be sent is never dropped silently: it stays when the sign-in ends or is renewed during a sync, and an item whose file or title the server refuses is named in Settings until "Sync now" gets it through or the student deletes it.

**Test:** Drop the completion response and retry; restart the server mid-upload and resume; assert exactly one item with the correct hash. `pilot/tests/interrupted-uploads.test.ts` covers an upload that expired, lost a part, met a full disk or began without an answer, and `pilot/tests/files-store-faults.test.ts` two that finish at the same moment. `pilot/tests/between-passes.test.ts` loses the answer to an upload or a new title, and lets the student or another device rename, encrypt or delete the item before the next sync. `pilot/tests/session-changes.test.ts` ends and renews the sign-in during a sync; in a browser, `pilot/e2e/session-changes.spec.ts` does so from another tab and sends a refused item again.

### P09 — Conflicts, tombstones and stale devices

**Statement:** Writes carry an expected revision. Deletion wins over any older revision, a stale device cannot recreate a deleted item, and two renames from the same base revision produce a reported conflict instead of a silent overwrite. Of a deleted item the server keeps only the ID, revision and kind: its title, source, hash and keys are gone from the database once the delete commits, and its files and the parts of an unfinished upload go right after. A file that the storage could not remove then goes within a day. Backups made before then keep them until they expire.

**Test:** Delete on A while B is offline with an older revision; reconnect B and replay its changes; assert the item stays deleted. Rename on both from the same revision and assert one succeeds and one reports a conflict. `pilot/tests/deleted-items.test.ts` reads everything the database holds after a renamed item is deleted, in the app and through the Telegram bot, and after an encrypted one is; it also deletes an item whose upload got no reply, and asserts that its device does not bring it back. `pilot/tests/left-over-files.test.ts` makes the storage fail right after a delete, and asserts that the daily check removes what was left, and nothing that a library has or can have again.

### P10 — Pause, vault removal and account switch

**Statement:** Pause stops new transfers and polling on that device only. Remove cloud vault deletes all of the account's cloud objects, also those a restored database does not name, and moves the vault to a new epoch that old devices cannot write to. Switching accounts never mixes two libraries, also when another tab of the same browser (which shares the session cookie) signs in as someone else. What the student chooses counts at once, also during a sync and in every open tab: a running sync stops at its next step, and never brings back what was paused, deleted or removed. Every open tab shows it at its next look, at most 15 seconds later, also a tab that showed Local only or the sign-in button. A tab that is behind undoes nothing: it neither removes nor resets a library set up since, nor signs out the next account.

**Test:** Pause and assert no further sync requests; remove the vault and assert an old device's writes are rejected; sign in as another user and assert the first user's items are not visible. Two tabs share one cookie jar: after tab 2 switches to account B, tab 1's engine for A is refused with `ACCOUNT_CHANGED`, nothing of B's reaches A's catalogue or offline copies, tab 1 then shows B, and signing out in tab 1 leaves B signed in (`pilot/tests/account-switch.test.ts`). `pilot/tests/restored-server.test.ts` removes a library whose newest files are missing from the restored database, and asserts that none is left; `left-over-files.test.ts` does so with a storage that fails. `pilot/tests/choices-during-sync.test.ts` pauses, resumes, deletes, removes, includes again and encrypts at every moment of a sync, in the tab that syncs and in another one. `pilot/tests/several-tabs.test.ts` asserts that a tab follows what was done in another one, and `pilot/tests/auto-sync-screen.test.ts` what Settings shows; in a browser, `pilot/e2e/session-changes.spec.ts` does both with two open tabs.

### P11 — All six formats within limits

**Statement:** Images, PDFs, notes, webpages, audio and video sync with their existing per-file limits, and the account quota is enforced on stored bytes rather than client-declared sizes.

**Test:** Sync one of each kind including the largest accepted size; exceed the account quota and assert a clear quota error with nothing partially published.

### P12 — Google sign-in

**Statement:** Users sign in with a Google account through Google sign-in run by the pilot server (no Firebase); only verified `@iitgn.ac.in` Workspace accounts get a session, each sign-in attempt is usable once, and sign-out ends cloud access on that device, in every open tab. If the student chooses to remove the account's copies too, that does not wait for the server, and a sync that was running puts none back. INSIIT handoff is future scope and is not claimed.

**Test:** Sign in with a test IITGN account and receive a session; a non-IITGN or personal Google account is refused; a replayed, expired, wrong-state or wrong-nonce return opens no session; after sign-out sync requests fail as unauthenticated. `pilot/tests/session-changes.test.ts` signs out at every moment of a sync, and asserts that nothing of the account stays on the screen and that syncing works again after the next sign-in. `pilot/tests/several-tabs.test.ts` does so with two tabs and with the copies removed, and asserts that none is left; it also lets a session end, signs out without a connection, and leaves at every moment while a tab opens the account.

### P13 — Durability, restart and backup

**Statement:** Synced data survives server restarts and container replacement, and a backup can be restored to a working state. Backups are made once a day, however often the server restarts and also after its clock was wrong, and a lost database connection does not stop the server.

**Test:** Restart the API and storage, then verify catalogue and originals; restore a backup into a fresh environment and verify an item end to end. `pilot/tests/backup-schedule.test.ts` starts the server often, with a wrong clock and with a damaged backup; `pilot/tests/postgres-connections.test.ts` drops connections at rest and in the middle of a request.

### P14 — Hosted PWA

**Statement:** The hosted origin serves the installable PWA over HTTPS with its workers, WASM runtime and policies; private API responses and signed object URLs are never cached by the service worker. No request for a page or file stops the server, however malformed.

**Test:** On the hosted origin, install the PWA, check the service-worker caches for private responses, update to a new build and confirm the library and offline originals remain. `pilot/tests/static-faults.test.ts` sends addresses such as `//`, leaves in the middle of a download and removes read permission, and asserts that the server still answers.

### P15 — Export, shutdown and privacy of metrics

**Statement:** Before the announced end date users can export their cloud originals; pilot metrics are aggregate counts only and never include document names, text or queries.

**Test:** Export a vault and compare hashes with the stored originals; inspect the metrics records and confirm they hold no document or query content.

### P16 — One server without a cloud account

**Statement:** The pilot runs on one server with PostgreSQL and two folders, behind the web server already there, without a cloud account. A synced original survives replacing every container, and a database backup with a copy of the folders restores on another server. A missing, unmarked or mixed-up folder stops the start instead of showing an empty library, and a full disk refuses new files without harming stored ones. When a server is restored from an older backup, every device gives back at its next sync what it saved or renamed since then, without a duplicate and without the student doing anything. The server sends its own security headers, and the app names who runs it and when it ends.

**Test:** `npm run test:pilot:campus` runs the release image from `pilot/deploy/campus` behind nginx: it uploads an original, replaces the containers, takes the disk away, backs up and restores on a second server, comparing SHA-256 each time, and puts back an earlier copy of the disk and gets the missing item from the device that saved it. `pilot/tests/restored-server.test.ts` covers older backups with two devices: items, titles and indexes the backup lacks, deleted items, offline copies, encrypted libraries and uploads that were under way. `pilot/tests/files-*.test.ts` cover folder faults, settings, a full disk and PostgreSQL, and `pilot/tests/security-headers.test.ts` keeps the headers equal to the Azure proxy's. HTTPS and a real Google account are checked by hand on the server itself.

### P17 — Sign in after opening from INSIIT

**Statement:** A student who opens AnyRecall from the INSIIT app and is not signed in gets one button on the Library that goes straight to Google sign-in, also where AnyRecall was already open. Until they press it, nothing contacts the pilot API because of it, and Google is never contacted. INSIIT passes no identity and signing in uploads nothing by itself. Declining, or choosing Local only, is remembered on that device until the student signs in.

**Test:** In a browser, arrive with `?from=insiit`, assert that no pilot API request was made, press the button and assert that the next page is Google's with this site's callback; cancel there and return to Settings. Decline, arrive again and assert that the offer stays away. Arrive in a tab where AnyRecall is already open. Tap without a connection, and try again from Settings with one. `pilot/tests/insiit-offer.test.ts` covers an expired session, a session that is still valid, signing in from Settings instead, an unreachable server and a server without Google sign-in.

## End-to-end encryption (opt-in)

A student can turn on end-to-end encryption for their cloud library in Settings. [e2ee-design.md](e2ee-design.md) has the design, formats and threat model; the wire changes are in [protocol.md](protocol.md#end-to-end-encrypted-items-opt-in). Plain libraries keep the behaviour of P01 to P15 exactly.

### E1 — No plaintext on the server

**Statement:** For a sealed item the server holds only ciphertext and public fields: no original, title, source URL, extracted text, transcript or vector reaches it, in any database row, change-feed entry, saved result, stored object or backup. Devices seal before upload with a per-item key wrapped by the vault key, and list and open sealed items like plain ones. A library can be encrypted while it is included: encryption is turned on first, so its first upload is already sealed, and the library is not included if that fails. Turned on during a sync, here or on another device, it leaves nothing out: what waits is sent sealed. A server that no longer says the library is encrypted, because it was restored from an older backup, is told again before anything else is sent, and never gets a readable item. Removing the cloud library ends its encryption: Settings says so, and the library that follows is encrypted only when the student turns that on again. Encryption is turned on only with the recovery code that the student was shown for this library. A screen that still says encrypted after the library was removed in another tab includes nothing before the student has chosen again.

**Test:** Items whose content, title and index text hold a unique marker are synced from an encrypted library; the marker is in no item row, change, request body or stored object (`pilot/tests/e2ee-client.test.ts`, `e2ee-server.test.ts`), and on PostgreSQL and Azure Blob in no exported row and no object (`e2ee-durable.test.ts`). Encrypting while including sends nothing until the recovery code is confirmed and uploads each item sealed from the start, never as a reseal (`e2ee-first-upload.test.ts`). In a browser the upload request carries sealed fields and no title (`pilot/e2e/encryption.spec.ts`). After a restore from a backup made before encryption was turned on, the settings are back and no request or stored object holds the marker (`restored-server.test.ts`). An upload that began in plain and expired before encryption was turned on starts over sealed (`interrupted-uploads.test.ts`). Encryption is turned on in the middle of a sync by this device, by another one (`between-passes.test.ts`) and with the button in Settings (`session-changes.test.ts`), and in the end every item is there and sealed. `several-tabs.test.ts` and `auto-sync-screen.test.ts` remove the library, or sign in as someone else, in one tab while the other one shows a recovery code, and remove it at every moment while the other one includes it encrypted.

### E2 — Another device needs the key

**Statement:** A device without the key applies and sends nothing for an encrypted library and says it is waiting for the key. A recovery code is accepted only when it matches the library's key check; a wrong code and a mistyped one are refused and nothing is kept. With the key, the device opens, downloads (byte for byte, also in chunks and from an offline copy) and searches sealed items like plain ones.

**Test:** `pilot/tests/e2ee-client.test.ts` ("E2 another device needs the recovery code"), `e2ee-durable.test.ts`, and in a browser `pilot/e2e/encryption.spec.ts`.

### E3 — Tampered ciphertext is refused

**Statement:** A changed, swapped, moved, cut or reordered chunk, sealed metadata moved from another item, or a wrong key is refused with a clear error and replaces nothing: no offline copy is kept and the item stays as the device last had it.

**Test:** Every tamper case of the envelope (`pilot/tests/e2ee.test.ts`) and, through the engine, a changed original and moved metadata (`e2ee-client.test.ts`, "E3").

### E4 — Turning encryption on seals what is already there

**Statement:** After encryption is turned on, the plain items of the library (except bot items) are sealed in place under the next revision, from a device's own copy or after downloading and checking them, and their indexes follow. The server then forgets the plaintext: earlier change-feed entries, saved results and finished uploads no longer describe the item, and its plain objects are deleted after the commit, or within a day if the storage fails just then. A rename made meanwhile is kept, also when the sealing was interrupted or another device did it. Earlier readable copies can remain in backups and storage recovery copies for up to 28 days, and the setup screen and Privacy Policy say so.

**Test:** `pilot/tests/e2ee-reseal.test.ts` (own items, another device's items with their index, a concurrent rename, stale and repeated reseals, and the store's forgetting on memory and PostgreSQL), `e2ee-durable.test.ts`, and in a browser `pilot/e2e/encryption.spec.ts`. After a restore from a backup made before the sealing, devices do not ask again and again for the readable originals that are gone, a large file goes on being sealed within the quota, a new title is kept when another device sealed the older copy first, and an item that two devices had sealed at the same time is sealed again (`restored-server.test.ts`). `between-passes.test.ts` renames an item while its sealing waits, and just after another device sealed it; `left-over-files.test.ts` lets the storage fail right after the sealing.

### E5 — Pairing passes the key safely

**Statement:** A new device gets the recovery secret from a device that has it through a typed 8-character code valid for 10 minutes. The new device commits to its public key before either key is shown and reveals it last, both devices show the same six-digit check number, and the secret is sent sealed to the new device only after the student confirms on both. A key swapped by the server makes the numbers differ or is refused. Pairing stays inside one account, wrong codes are limited, and the record is deleted at the end.

**Test:** `pilot/tests/e2ee-pairing.test.ts` (including a server that swaps either key), `e2ee-server.test.ts` ("E5"), `e2ee-durable.test.ts`, and two browser windows in `pilot/e2e/encryption.spec.ts`.

### E6 — Bot items stay plain and the bot sees only them

**Statement:** In an encrypted library the Telegram bot keeps saving plain items; devices never seal them, the server refuses to, and the app labels them "Sent through Telegram, readable by the pilot service". The bot never reads a sealed item, and its search replies say that it searches only what was sent to it.

**Test:** `pilot/tests/e2ee-server.test.ts` ("E6"), `e2ee-reseal.test.ts` ("E6") and `pilot/tests/telegram.test.ts` ("says it searches only what was sent here once the library is end-to-end encrypted").

### E7 — Export with the key

**Statement:** Exporting an encrypted library writes decrypted originals and titles, checked against their sealed hashes, and without the key on the device it stops and asks for the recovery code.

**Test:** `pilot/tests/e2ee-client.test.ts` ("E7 export of an encrypted library").

### E8 — The key never leaves a device in the clear

**Statement:** The recovery secret and the keys derived from it are never sent in any request, except sealed to a new device during pairing.

**Test:** A request recorder over turning encryption on, syncing and pairing finds no form of the secret or recovery code in any body (`pilot/tests/e2ee-client.test.ts`, "E8"; `e2ee-pairing.test.ts`).

## WhatsApp channel (opt-in)

These statements cover the optional WhatsApp channel ([whatsapp.md](whatsapp.md)): students message the bot's number, agree to its notice, and the pilot server stores what they send in a vault for that sender, indexes it, answers searches in the chat and opens that vault in the app from a one-time link. A student who never messages the bot sees no change, and P01 to P15 are unchanged. Tests run against a stand-in for Meta's Graph API with webhook deliveries in Meta's documented format; claims about the real Meta number need their own evidence.

### W1 — Consent before anything is stored

**Statement:** Nothing a sender sends is stored, in their vault or as message content, until they reply `AGREE` to the consent notice. The notice is sent once, and the consent time and notice version are recorded.

**Test:** A new sender's forwarded note, photo and `note ` message store no item, download no media and keep only each message's ID and type; they get the notice once (it names what is saved, Meta's decryption and 30-day retention, server processing, the 18+ age limit, `DELETE ALL` and the privacy link, and ends "Reply AGREE to start."), and a later message gets no second notice. An `AGREE` before the notice only gets the notice, a notice that could not be sent goes out with the next message, and a `START` after a `STOP` before consent asks for `AGREE`. A save still downloading when `DELETE ALL` is confirmed by another worker stores nothing and sends no confirmation. After `AGREE` the consent time and version are stored, the student is asked to send earlier things again, and a note is saved. `HELP` and `PRIVACY` work before consent, and each sender consents for themselves.

### W2 — Exact original

**Statement:** A file saved from WhatsApp is stored byte for byte: its SHA-256 equals the `sha256` WhatsApp sent with it, and downloading it through `GET /items/{globalId}/original` returns identical bytes.

**Test:** Send a photo (base64 `sha256`, direct URL) and a PDF (looked up by media ID, hex `sha256`); compare the stored item's hash and the downloaded bytes with the source. Bytes that do not match are never stored.

### W3 — No duplicates from retries

**Statement:** A webhook delivered more than once, delivered concurrently, or a job retried after a crash or a lapsed lease never creates a second item or sends a second confirmation.

**Test:** Deliver the same webhook twice and three times at once, run two workers together, crash a job after it published its item, and let a stalled worker finish after another took over its job; assert one item and one confirmation each time.

### W4 — Signed deliveries only

**Statement:** A webhook request with a missing or wrong `X-Hub-Signature-256` is rejected before its body is parsed, and nothing from it is stored or answered.

**Test:** Send deliveries with no signature, a signature made with another secret, a malformed header and a body changed after signing; assert 401 or 403, no recorded message, no job, no item and no reply.

### W5 — One vault per sender

**Statement:** Each sender's items are stored only in that sender's vault (`wa:<business-scoped user ID>`), and cannot be read with another sender's session or a Google account's session.

**Test:** Two senders each save a note; each vault holds only its own item and storage key; reading the first sender's original with the second sender's or a Google account's session returns `NOT_FOUND`, and their change feeds do not list it.

### W6 — Open the app from WhatsApp

**Statement:** `OPEN` (and the link after a search result) gives a one-time link, valid for 10 minutes and stored only as a hash, whose confirmation page opens a normal session for that sender's `wa:` vault after a same-origin `POST`. The app then lists and searches the vault's items without uploading the device's own library (P02). An expired, used or unknown link opens nothing.

**Test:** The link's 32-byte token is in the path and only its SHA-256 is stored. `GET` shows a page with a strict CSP, no scripts or external resources and the masked identity, and uses nothing up; `POST` from the pilot origin redirects to `/?signin=whatsapp#/settings` with a session cookie like other sessions, whose `/session` shows the masked label and whose writes still need CSRF. A second use, a use after 10 minutes, another or no `Origin`, and unknown or malformed tokens get the error page and no cookie (a refused origin leaves the link usable). The session cannot read another sender's original. In the app (Playwright), following the link shows "Signed in as WhatsApp ••••3210" and lists the WhatsApp item while "Include this device's library" is still offered and nothing is uploaded; a client test checks that listing the vault sends only `GET` requests.

### W7 — Server indexing with the app's engine

**Statement:** The server indexes an opted-in WhatsApp item with the app's own engine and default model and publishes a bundle with the current `INDEX_VERSION` that passes the P05 checks; the app's cloud search then finds it.

**Test:** With pinned real models, the engine host indexes `sample-03.pdf` and `sample-01.jpg`; both bundles pass `validateIndexBundle` with the app's `INDEX_VERSION`, their segments equal what the app stores for the same files, and the app's search over them returns the PDF at page 2 for its fixture question. With a stand-in engine, a stored item's bundle is published like `PUT /items/{id}/index` (same checks, quota, object key and change feed); a deleted item gets none, a renamed one is indexed with its new title, failures are retried with the job backoff, and a refused original or full quota fails the job once and tells the student once.

### W8 — Search in WhatsApp

**Statement:** Typed text that is not a command or a save is a search of only the sender's items, answered with a list of at most five results within Meta's limits; picking one sends the original back with a link to open the app. For a fixture library, the bot's top result is the same item and location the app's own search returns.

**Test:** With pinned real models, the bot indexes `sample-03.pdf` and `sample-01.jpg` sent over WhatsApp; for the queries of the W7 test its top rows are the PDF at page 2 and the photo, and the app, signed in through the bot's link, returns the same item and location first. With a stand-in engine: the list has at most five rows, titles of at most 24 code points, descriptions of at most 72 with the page and an excerpt, a 20-character button and row IDs of the global ID and location; items still being indexed match by title and say so; without an engine, or when it fails, search is by keyword and says so; no match says "only things you sent here are searched"; another sender's items are never found. A picked PDF is uploaded byte for byte and sent as a document with its title and page, a photo as an image, a note as text, each followed by an "Open in app" link that works; another vault's or a deleted item is reported as gone, and a pick is answered once.

### W9 — DELETE ALL

**Statement:** `DELETE ALL` followed by `CONFIRM DELETE` within 10 minutes erases the sender's vault through the same reset as `DELETE /vault` (objects deleted, epoch moves), revokes that vault's app links and sessions, and keeps only what dedupe needs. Nothing is erased without confirmation, and other senders are untouched.

**Test:** Without `CONFIRM DELETE`, with it before any request, or 601 seconds after the request, items stay. Confirmed within 10 minutes: no live items, the epoch moves, the original and index objects are gone, a link-opened session and another session for the vault get 401, an unused link no longer opens, the stored message keeps only its ID and type, the sender's number and consent are cleared, a repeated delivery of an erased message does not bring it back and the next message gets the consent notice again; the other sender's items, session and consent are unchanged.

## Telegram channel (opt-in)

These statements cover the optional Telegram channel ([telegram.md](telegram.md)): students open the bot in Telegram and link it to their IITGN Google account, and the pilot server then stores what they send in that account's own cloud library (the one the app's Auto-sync uses), indexes it, answers searches in the chat and opens the account in the app from one-time links. It reuses the WhatsApp channel's core, so W1 to W9 and P01 to P15 are unchanged, and a student who never opens the bot sees no change. Tests run against a stand-in for the Telegram Bot API with updates in Telegram's documented format, and with test-signed ID tokens (the development signer, or a stand-in for Google's token endpoint) in place of Google; claims about the real bot and real IITGN sign-in need their own evidence on the pilot.

### T1 — Login before anything is stored

**Statement:** Until a Telegram user links an IITGN account, nothing they send is stored (no item, no message content, no download) and nothing is searched. `/start` and `/login` answer with a notice (what is saved, that our server stores and processes files and sees searches, that chats with bots are not end-to-end encrypted, the 18+ age limit, `/logout`, `/delete` and the privacy link) and a "Log in with IITGN" button carrying a one-time login link; `/help` and `/privacy` work without login; any other message gets "Log in first with /login." Linking records the consent time and notice version.

**Test:** A new user's forwarded text, photo, `note ` message and a typed search store no item in any vault, fetch no file, call no engine and keep only each message's key and type; each gets "Log in first with /login." `/start` sends the notice with its button, and only the login token's SHA-256 is kept, with the message carrying the button. `/open`, `/delete`, `/logout` and button taps before login get the same line. After linking, the consent time and version are stored and a note is saved; `/stop` pauses until `/resume`. A save still downloading when `/delete` is confirmed or `/logout` is handled by another worker, or when the user's link no longer points at that account, stores nothing and sends no confirmation.

### T2 — Exact original

**Statement:** A file saved from Telegram is stored byte for byte in the linked account: its size equals the size Telegram declared, its SHA-256 is computed by the server from the downloaded bytes, and `GET /items/{globalId}/original` with the account's own session returns identical bytes. Of a photo's sizes the largest is saved. Files over the app's limits are refused before they are downloaded.

**Test:** Send a photo in two sizes and a PDF document; only the largest size and the PDF are fetched, and the stored hash, size and downloaded bytes equal the source. A download one byte short is not stored and the job is retried, then stored correctly. A PDF or photo declared over 20 MB, or one Telegram refuses as too big, is refused with a reply giving its size (when known) and the limit, and nothing is downloaded. Voice notes, audio, video, stickers, Office documents and locations are refused with a reply naming what was sent and what can be saved. Forwarded text (`forward_origin` or `forward_date`), `note ` and `save ` messages and a single link are saved as notes (and recorded as saved through Telegram), a forwarded `/help` is saved rather than answered, and other typed text is a search.

### T3 — No duplicates from redelivery

**Statement:** An update delivered more than once or concurrently, worked by two workers, or a job retried after a crash never creates a second item or sends a second reply. Messages are deduplicated by chat and message ID and button taps by callback query ID.

**Test:** Deliver the same update twice and three times at once, run two workers together, crash a job after it published its item and retry it, and deliver it again later; assert one item, one confirmation and one record of it as saved through Telegram. A redelivered result button tap is answered once. Long polling stores the next offset after each batch, so a restarted poller asks from it; an update seen by two pollers before an offset was stored is recorded once.

### T4 — Webhook secret token

**Statement:** In webhook mode, a request to `/api/v1/telegram/webhook` whose `X-Telegram-Bot-Api-Secret-Token` is missing or does not match the configured secret (compared in constant time) is rejected before its body is read, and nothing from it is stored or answered.

**Test:** Post an update with no header, a wrong one and one with an extra character; assert 401 or 403, no recorded update, no job and no reply. `setWebhook` is called with the secret token and only `message` and `callback_query` updates; long polling calls `deleteWebhook` before polling. Group chats, other bots and malformed updates are ignored.

### T5 — Linked accounts kept apart

**Statement:** A Telegram user's items go only into the account they linked (`google:<sub>`), never into a separate Telegram vault, and appear in that account's change feed for the app; they cannot be read with another account's session, and another account's result button finds nothing. A Telegram user links to one account at a time, and a second Telegram user can link to an account only through that account's own sign-in (a session opened from a Telegram app link does not count).

**Test:** Two users link two accounts and each saves a note; each account holds only its own item and storage key, its own session's change feed lists it and the other's does not, reading it with the other account's session returns `NOT_FOUND`, no `tg:` vault has any change, and the first user's result button tapped by the second answers that the item is not in their library. A second Telegram user's login link opened without a session, or with a session from the first user's app link, shows sign-in and links nothing; with the account's own sign-in it links, and both users then save into that account. User IDs that are not positive whole numbers, and bots, are refused.

### T6 — Login and app links

**Statement:** The login button's link (`/api/v1/telegram/link/{token}`) and `/open` (and the button after a search result, `/api/v1/telegram/open/{token}`) are one-time links: 32 random bytes in the path, stored only as their SHA-256, valid for 10 minutes and used at most once, each only for its own purpose. A login link's page, with a valid session from the account's own sign-in, asks "Link Telegram <name> to <email>?" with the consent wording, and its same-origin Continue `POST` links the user, after which the bot says "Linked to <masked email>" and the used login buttons are removed. Without such a session the page starts Google sign-in (state, nonce and PKCE as for P12) and Google's return comes back only to that login link's page; non-IITGN accounts are refused. Relinking to another account needs `/logout` first. An app link's page shows the account's email, and its same-origin `POST` opens a normal session for the linked account (as after its own sign-in, so P02 holds) while the user is still linked to it.

**Test:** `GET` shows a page with a strict CSP and no scripts and uses nothing up; another or no `Origin` gets 403 and the link stays usable; `POST` links the user to the session's `google:` account, records it, the chat gets "Linked to s•••a@iitgn.ac.in…" and the button is removed; a second use, a use after 10 minutes, a malformed token and the other purpose's path get the error page. On a Google server, the page redirects to `/auth/google/start?return=<this path>`, Google gets state, nonce and the S256 challenge, and the callback (exchanging the code with the matching verifier) returns to the link page with a session; `return` values other than a login link path (other origins, `//host`, `..`, app links, Settings) get 400; a return cookie not made for that attempt is ignored; personal, other-domain or wrong-nonce returns open no session and link nothing. Development sign-in on the page refuses a non-IITGN email and returns an IITGN one to the link. `/login` while linked says to send `/logout` first, and after `/logout` the user links another account and saves there. An app link `POST` redirects to `/?signin=telegram#/settings` with a session whose `/session` has the account's email and `via: "telegram"` and no `kind`, lists the account's Telegram-saved and app-synced items, and still needs CSRF for writes. In the app, `signin=telegram` activates Auto-sync only with such a session (not a WhatsApp one or the account's own sign-in), and `signin=whatsapp` not with it. In Chromium (Playwright): development sign-in in the app, the bot's login link, Continue, a note sent to the bot, and the app lists it for that email once the device's library is included, with nothing uploaded before; an app link signs a second browser in as that email with nothing uploaded.

### T7 — Server indexing with the app's engine

**Statement:** The server indexes a Telegram item with the same engine host and indexer as WhatsApp items (W7) and publishes its bundle into the linked account like `PUT /items/{id}/index`.

**Test:** With a stand-in engine, a saved PDF gets a published bundle for its current original under the account's vault and epoch, made from its title and bytes. When the engine refuses an original (with the app's own messages: over 50 pages, password, unreadable PDF, undecodable image, nothing searchable) or the quota has no room for the index, the item stays saved and the user is told once, with the file name, the reason and what to do; for a 71-page PDF: "Lecture 19_01_04_2026.pdf" has 71 pages — search works on PDFs up to 50 pages. It's still saved; split it into smaller PDFs to make it searchable. The real-model checks of W7 cover the engine host itself, and with the real engine a 71-page PDF and a damaged PDF give those replies.

### T8 — Search in Telegram

**Statement:** Typed text that is not a command or a save is a search of the linked account's whole library (items saved through Telegram and items synced from the app, by meaning where they have a usable index, by title otherwise), answered with at most five results and one button per result (in a library with end-to-end encryption on, only the plain items, those saved through Telegram, are searched, and the reply says so: see E6); each button's data is a short random token (within Telegram's 64 bytes) stored with the item, place and account and valid for a day. Tapping one sends the original back with an "Open in browser" button, and every tap is acknowledged. For a fixture library, the bot's top result is the same item and location the app's own search returns for that account.

**Test:** With pinned real models, the bot, linked to an account, indexes `sample-03.pdf` and `sample-01.jpg` sent as files; for the queries of the W7 test its top buttons are the PDF at page 2 and the photo, and the app, signed in as that account through the bot's app link with the device's (empty) library included, returns the same item and location first. With a stand-in engine: seven notes give five buttons of `p:` and 12 characters; a note synced from the app with its index is found and sent back; a picked photo is sent with `sendPhoto` and a PDF with `sendDocument`, both byte for byte with the title (and page) as caption, a note as text, each followed by a working "Open in browser" link; items still being indexed match by title and keyword-only search says so; no match says so; an expired or unknown button says the result expired; every tap is answered with `answerCallbackQuery`.

### T9 — /delete and /logout

**Statement:** `/delete` followed by its "Yes, erase my Telegram items" button within 10 minutes erases only the items saved through Telegram into the linked account, each through the same steps as `DELETE /items/{id}` (a tombstone in the change feed so other devices remove it, then its original and index objects), revokes the user's links and result buttons, and unlinks; it never removes the rest of the library, its epoch or its sessions, and its replies say that removing everything is in the app's Settings. `/logout` unlinks and revokes the user's unused links and keeps what was saved. Tapped one-time buttons are removed from the chat. Other users are untouched.

**Test:** The button without `/delete`, or 601 seconds after it, erases nothing (and its button is removed). Within 10 minutes: the Telegram-saved PDF and note are tombstones at the next revision in the account's change feed, their objects are gone, the note synced from the app and its object stay, the epoch is unchanged, the account's own and app-link sessions still work, the user is unlinked, an unused app link and the result buttons no longer work, the stored message keeps only its key and type, the username and consent are cleared, a redelivered update does not bring the item back and the next message gets "Log in first with /login."; the other user's items, link and consent are unchanged. After `/logout` the saved note stays, unused app and login links no longer open and their buttons are removed, another user's links still work, and messages get "Log in first with /login."

### Telegram transport and safety checks

A message's content is kept only while it is handled, on Telegram and WhatsApp alike: once its job is done or has failed for good (a saved note, a search, a refused contact or location, a result tap), only its key and type stay, also after the item is deleted in the app or the cloud library is removed; a sweep in the server's clean-up forgets the content of any handled message that still has it (`pilot/tests/telegram.test.ts`, "Message content is kept only while it is handled"; `whatsapp.test.ts`).

Beyond T1 to T9: replies to one chat are spaced at least a second apart (Telegram allows about one message a second per chat) and HTTP 429 is waited out for Telegram's `retry_after`; downloads stop as soon as they pass the limit; the bot token appears in no error, log line or description, whether Telegram refuses a call, the server cannot be reached or the token is wrong; with `PILOT_TELEGRAM_ALLOWED_USERS` set, anyone else gets a "not open yet" reply and nothing of theirs is stored; settings are all or none and errors name the setting, never a value; a local trial may use development sign-in for linking only while listening on loopback, and behind a tunnel only with memory storage; linked accounts, links, Telegram-saved items and sessions opened from a Telegram link are kept on memory and PostgreSQL alike and survive a backup and restore (`pilot/tests/telegram-transport.test.ts`, `telegram-config.test.ts`, `telegram-store.test.ts`, `telegram-entry.test.ts`).

While a search runs or a file the student sent is being indexed, the chat shows "typing…" until the reply; a search that has waited 5 seconds for a file of the same account being indexed first gets one short message saying so; a chat action that fails never changes a reply; and the server logs how long each search and index job took, with no query text or user (`pilot/tests/telegram.test.ts`, "Typing and slow searches"; [telegram.md](telegram.md#while-the-student-waits)).
