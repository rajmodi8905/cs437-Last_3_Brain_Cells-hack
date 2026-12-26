# AnyRecall in the INSIIT app

[anyrecall.patch](anyrecall.patch) adds AnyRecall to the INSIIT app ([Metis-IITGandhinagar/insiit-ui-react-native](https://github.com/Metis-IITGandhinagar/insiit-ui-react-native)). It is a proposal: its maintainers have not reviewed or accepted it yet.

| Screen in INSIIT | What the patch adds                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| Home, Services   | An AnyRecall tile that opens the student's library. AnyRecall then offers one tap to sign in with IITGN Google. |
| Announcements    | "Save to AnyRecall" on each announcement, with its title, text and date.                                        |
| Event details    | "Save to AnyRecall", with the title, place, date, time and description.                                         |

<img src="home.png" width="240" alt="Services on the INSIIT home screen with a fifth tile, AnyRecall"> <img src="announcements.png" width="240" alt="Two INSIIT announcements, each with a Save to AnyRecall button"> <img src="event.png" width="240" alt="INSIIT event details with a Save to AnyRecall button under the date">

The tile and buttons stay hidden until INSIIT sets AnyRecall's address, so the patch can be merged first and switched on later. It adds no package, permission or server change.

## Apply it

In a checkout of the INSIIT app:

```sh
git apply --3way path/to/docs/integration/insiit/anyrecall.patch
```

Then set the address in `.env` and restart with a cleared cache (`npx expo start --clear`):

```text
EXPO_PUBLIC_ANYRECALL_URL=https://<AnyRecall site>
```

It changes only JavaScript, so it does not need a new native build.

## What INSIIT passes

INSIIT opens an ordinary [save link](../save-link.md) in the phone's browser. It passes no account, sign-in token or student detail, and leaves out the email address of whoever posted the announcement. The text follows the `#`, a part of the address that browsers do not send to the site. The student checks the note in AnyRecall and saves it there.

Signing in is AnyRecall's own Google sign-in. This is a link between two apps, not a shared login.

## What was checked

On INSIIT commit `1b24e08` (19 December 2026):

- The patch applies. TypeScript reports the same single error with and without it (`RootNavigator.tsx`, line 44).
- The Android bundle builds with the address set and with it blank.
- The three changed screens, with INSIIT's own theme, were rendered in desktop Chromium through `react-native-web` with native modules replaced by stand-ins. Each button opened AnyRecall with exactly the text shown, including `&`, `#`, `₹` and Hindi. The pictures above come from there.
- `tests/app/insiit-patch.test.ts` runs the patch's link code against AnyRecall's link reader on every CI run.

**Not checked:** the patch has not run on a phone or inside a real INSIIT build.

## Limits

- An announcement's image is not saved, only its text.
- If AnyRecall is installed, Android may open the link in the installed app or in the default browser. They share one library when AnyRecall was installed from that browser.
- On an iPhone, AnyRecall added to the Home Screen has [its own storage, apart from Safari's](https://webkit.org/tracking-prevention/). A note saved in Safari is not in that library unless Auto-sync is on in both. INSIIT supports Android today.
