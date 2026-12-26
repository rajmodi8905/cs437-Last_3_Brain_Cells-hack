# Save to AnyRecall links

Any app or web page can offer a "Save to AnyRecall" button with an ordinary link. It needs no account, API key or library, and works on phones and laptops.

```text
https://<AnyRecall site>/#/add?title=<title>&text=<text>
```

```js
const saveLink = (site, title, text) =>
  `${site}/#/add?title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}`;
```

Open the link in the browser, not in a web view inside your app: a web view has its own storage, so the student would not find the note again.

## What the student sees

AnyRecall opens on Add with the note filled in. Nothing is saved until they press **Save locally**. If they had already started something there, the app asks before replacing it.

## Rules

| Part      | Rule                                                                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`   | Optional. Cut to 120 characters.                                                                                                                                           |
| `text`    | Shown as plain text; markup is not interpreted. Cut to 20,000 characters, and the student is told so. Put a web address in the text if there is one.                       |
| Encoding  | Encode each value on its own with `encodeURIComponent`. An unencoded `&` or `#` ends the value early.                                                                      |
| After `#` | Keep the values after the `#`. Browsers do not send that part to any server, so the text stays on the device. AnyRecall removes it from the address as soon as it is read. |
| Not for   | Passwords, sign-in tokens or anything else secret. The browser may keep the address it was asked to open in its history.                                                   |

The behaviour is specified as S17 in [SPEC.md](../../SPEC.md) and tested in `tests/app/save-link.test.tsx` and `tests/e2e/save-link.spec.ts`. The INSIIT app's use of it is in [integrations/insiit](../../integrations/insiit/README.md).
