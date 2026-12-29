# Save to AnyRecall links

Any app or web page can offer a "Save to AnyRecall" button with an ordinary link. It needs no account, API key or library, and works on phones and laptops.

```text
https://<AnyRecall site>/#/add?title=<title>&text=<text>
```

```js
const saveLink = (site, title, text) =>
  `${site}/#/add?title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}`;
```

Open the link in the browser, not in a web view inside your app. A web view has its own storage, so the student would not find the note again.

## What the student sees

AnyRecall opens on Add with the note filled in. Nothing is saved until they press **Save locally**. If they had already started something there, the app asks first, and only a note is replaced. If they save that first and nothing else is left there, the link's text is filled in next. What is not saved yet, also on another tab of Add, stays there while the app is open, whichever link or screen is opened.

If the page closes first, the next visit to Add brings back what the student wrote or changed. That matters on Android, which opens each link to the installed app in a new page and closes the one before it. A link's own text is not kept until the student changes or saves it; they can press the button in your app again.

## Rules

- **`title`** is optional and cut to 120 characters.
- **`text`** is shown as plain text; markup is not interpreted. It is cut to 20,000 characters, and the student is told so. To save a web address, put it in the text.
- **Encode each value** with `encodeURIComponent`. An unencoded `&` or `#` ends the value early.
- **Put everything after the `#`.** Browsers do not send that part to the site, so the text stays on the device. A `?` before the `#` would also make the browser reload an AnyRecall that is already open.
- **Do not send secrets**, such as passwords or sign-in tokens. AnyRecall removes the text from the address as soon as it has read it, but the browser may keep the first address in its history, and sync that history to the student's other devices.

The behaviour is specified as S17 in [SPEC.md](../../SPEC.md) and tested in `tests/app/save-link.test.tsx`, `tests/app/unsaved-note.test.tsx`, `tests/e2e/save-link.spec.ts` and `tests/e2e/started-note.spec.ts`. The [INSIIT app patch](insiit/README.md) uses it.
