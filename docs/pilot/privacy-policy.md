# Privacy Policy

Pilot version 3.0 · Updated 30 December 2026

AnyRecall is a student project by Raj Modi, Chaitanya and Nakshatra. This policy covers the app and its optional cloud library, which is called Auto-sync. Do not rely on this experimental service as your only copy of important material.

Auto-sync needs a server. Once you set it up, Settings names who runs the server you use and how to reach them, and shows when cloud access ends if a date is set. The pilot's first server, on Microsoft Azure, ended on 6 December 2026 at 17:47 IST (12:17 UTC). Libraries on it can no longer be opened, and the project team deletes what it stored after the recovery period described below.

## Local only

Local only is the default. No account is needed to save, process, search or open a local library. Originals, titles, source URLs, extracted text, transcripts, embeddings and processing records stay in this browser's IndexedDB. Models and runtimes are stored in browser Cache Storage. What you have started on Add and not saved yet is kept in this browser's local storage, so that it is not lost when the page closes; of chosen files, only the name and size, and a title you typed for one. That copy is never sent anywhere, and it is removed when you save, replace, empty or discard what you started. Local only does not contact the pilot API or initialize sign-in. Set up Auto-sync explicitly contacts the sync service; this choice is remembered here so a previously enabled account can reconnect after a reload. Sign-out clears that choice. Nothing from a local library is uploaded unless you sign in and explicitly include it.

## Links from INSIIT and other apps

INSIIT and other apps can open AnyRecall with a note already filled in. The text of the note is in the part of the address after the #, which browsers do not send to any server. AnyRecall takes it out of the address as soon as it has read it. The note is added to your library only when you press Save locally. If you change it first, or it cannot be saved, it is kept on this device like anything else you have started. Your browser may keep the first address in its history, and sync that history to your other devices if you turned that on.

INSIIT does not tell AnyRecall who you are and does not sign you in. After you open AnyRecall from INSIIT, the app offers a button to sign in with your IITGN Google account. The offer contacts neither the server nor Google until you press it.

## Optional Auto-sync

Auto-sync requires a verified IITGN Google Workspace account (@iitgn.ac.in). Google handles sign-in and supplies the server with identity information, including a stable account identifier and email. The server uses a secure session cookie for access; it does not receive your Google password.

Signing in alone does not upload a library. Including this device's library uploads its originals and metadata, including titles, capture times and source URLs, to your account's private cloud library on the server. Compatible embeddings, extracted text and source locations such as PDF pages or media times also sync, so other signed-in devices can search locally without first downloading originals.

Processing, query embedding and ranking run on your devices. Search queries are not sent to the server. There is no cloud inference. Cloud access is authenticated and uses HTTPS. Unless you turn on end-to-end encryption (below), this is not end-to-end encryption: the people who run the server, and any company that hosts it for them, can technically access stored content, and the server's disk may not be encrypted. Someone with access to your browser profile may also access its local library and retained account data.

## Optional end-to-end encryption

Auto-sync can also be end-to-end encrypted. It is off unless you turn it on in Settings, and it then covers your whole cloud library. Turn it on while you include a library, and nothing of that library is ever uploaded readable. Your devices encrypt originals, titles and other item details, extracted text and embeddings before upload, with a key that only your devices hold. The server then stores only encrypted data, and the people who run it cannot read that. They can still see your account, how many items you have and roughly how large they are, when items are added or changed, and the network information of each request.

Turning it on shows a recovery code. A new device needs that code, or a device that already has the key, to open the library; pairing two devices uses a short code and a six-digit number that both devices show and you compare. The key is kept in each device's browser storage, so someone with access to that browser profile can use it, as they can the local library. If you lose the recovery code and every device that has the key, nobody can recover your cloud library, including the project team and the people who run the server. There is no reset by email or Google.

Items already in your cloud library are encrypted on the next sync and their readable copies are deleted; earlier readable copies can remain in backups and recovery copies for up to 28 days, as described below. Export still downloads readable ZIP files, so keep them private. The app itself is delivered by the server, so a changed version of the app could read the key: encryption protects the stored library, not against the people who run the service changing the app.

## Telegram and WhatsApp bots

The pilot on Azure also had an opt-in Telegram bot. It ended with the pilot on 6 December 2026, and no server runs it now. It worked on the server: it stored what students sent to it in their cloud library, and searched that library for them. In an end-to-end encrypted library it could read and search only what was sent to it, and that part stayed readable by the server. What the bot stored is deleted with the rest of the Azure server's data. Telegram keeps chats under its own terms, so delete the chat there too if you want it gone. The notice students agreed to is in the repository: docs/pilot/telegram-privacy.md.

A WhatsApp bot was also built, but it was never opened to students. Its notice is in docs/pilot/whatsapp-privacy.md.

## Requests and technical records

Opening the app sends ordinary requests to the server that hosts it. Technical operational records can include IP addresses, request times and errors. No advertising or behavioral analytics is implemented, and the application does not record document titles, extracted content or queries as usage metrics. Counts displayed in Settings describe your library, not a claim about overall adoption.

Explicit offline setup downloads pinned model files from Hugging Face, English OCR data from jsDelivr, and runtime files from the app host. Those providers receive download requests, without your library content or queries. Model downloads are a setup step; inference runs locally. If you add your own search model in Settings, the model ID you type is sent to Hugging Face to look up and download that model's files; the model then runs on this device like the default one, and your library content and queries are never sent.

Capturing a public webpage requests the URL you enter. The destination receives ordinary network information, such as your IP address. Browser rules may block capture; you can paste text or import an inert snapshot instead. Imported HTML never executes. Opening an external source, Google sign-in, the repository or the issue tracker contacts that service under its own policy.

## Pause, downloads and deletion

Pause stops new background sync transfers on this device. It does not delete cloud copies. Sign-out ends this device's cloud session. The sign-out checkbox can additionally remove this account's downloaded originals and sync data here; local library originals remain unless you delete them separately.

Keep offline downloads a verified original into this account's device storage. Remove download deletes that local offline copy, while retaining the cloud item and its searchable catalogue. Deleting a cloud item deletes its active cloud original and index, and what the server's records say about it, such as its title and source. A marker without those details stays, so that your other syncing devices remove the item too. Removing the cloud library removes its active cloud data, including its end-to-end encryption settings and any pairing in progress, and resets the vault so old devices cannot upload without starting again. Earlier manual exports and other independent copies are outside these deletion controls.

The server backs up its database daily and keeps the newest 14 backups. They hold accounts and item details such as titles, not originals. Whoever runs the server may also keep recovery copies of the files and backups, on another machine or in storage that keeps deleted files for a time. Deletion removes active access at once, but deleted content can remain in backups and recovery copies for up to 28 days.

After a failure the server may be restored from a backup. Your devices then send again what they saved since that backup. Items you deleted since then can be listed again, and you can delete them again.

## Export, storage and end of service

Export cloud library downloads every current cloud original and its metadata in unencrypted ZIP files, with length and SHA-256 verification. Embeddings, model weights and session credentials are excluded. Large libraries are split into archives within local restore limits. Allow multiple downloads when prompted and keep the ZIPs private. Settings can restore each archive into a local library for re-indexing. Export needs a working signed-in connection; a library that changes during export requires a retry.

Browser storage can be cleared or evicted. Persistent storage requests are best-effort; the browser and operating system control backups and permissions. Download and back up important originals, and export your cloud library before the end date if Settings shows one. When a server ends, cloud access and export end with it, and whoever runs it deletes what it stored. Libraries on your devices stay. No indefinite cloud availability is promised.

## Contact

Ask whoever runs your server about your data on it; Settings shows their contact. For data on the Azure server that ended, write to a member of the project team at their IITGN address. Report problems with the app at https://github.com/rajmodi8905/cs437-Last_3_Brain_Cells-hack/issues . Do not attach private documents, credentials or identifying content to public issues. Changes to data handling require an updated policy.
