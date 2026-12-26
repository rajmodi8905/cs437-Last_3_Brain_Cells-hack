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

AnyRecall opens on Add with the note filled in. Nothing is saved until they press **Save locally**. If they had already started something there, the app asks before replacing it; if they save that first, the link's text is filled in next. What is not saved yet stays on Add while the app is open, also when another link or screen is opened.

## Rules

- **`title`** is optional and cut to 120 characters.
- **`text`** is shown as plain text; markup is not interpreted. It is cut to 20,000 characters, and the student is told so. To save a web address, put it in the text.
- **Encode each value** with `encodeURIComponent`. An unencoded `&` or `#` ends the value early.
- **Put everything after the `#`.** Browsers do not send that part to the site, so the text stays on the device. A `?` before the `#` would also make the browser reload an AnyRecall that is already open, and lose a note the student was writing.
- **Do not send secrets**, such as passwords or sign-in tokens. AnyRecall removes the text from the address as soon as it has read it, but the browser may keep the first address in its history, and sync that history to the student's other devices.

The behaviour is specified as S17 in [SPEC.md](../../SPEC.md) and tested in `tests/app/save-link.test.tsx` and `tests/e2e/save-link.spec.ts`. The [INSIIT app patch](insiit/README.md) uses it.
