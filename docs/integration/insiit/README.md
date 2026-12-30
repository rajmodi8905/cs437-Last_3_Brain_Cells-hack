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

On 29 December 2026 it ran in a real INSIIT build on a phone (moto g85 5G, Android 16, Chrome 159), with INSIIT's start fixed as described below. The tile and both Save buttons work, also in airplane mode, with the largest system text and in INSIIT's dark theme. Notes with symbols, Hindi, Gujarati, emoji and up to 19,000 characters arrived unchanged. [All steps and results](../../verification/2026-12-29-insiit-phone.md).

**Found there, and fixed after it:** with AnyRecall installed on the home screen, a link from INSIIT threw away a note in AnyRecall that was not saved yet ([issue 84](https://github.com/rajmodi8905/cs437-Last_3_Brain_Cells-hack/issues/84)). AnyRecall now brings the note back and asks first. `tests/e2e/started-note.spec.ts` checks this in desktop Chromium, closing the page and opening a new one as Android does. The steps on the phone still have to be repeated.

**Not checked:** Google's own sign-in page, a release build of INSIIT, and an iPhone.

## INSIIT needs a fix to start

At `1b24e08` INSIIT stops with an error before its first screen, with or without this patch: `RootNavigator.tsx`, line 44, uses a notification that is not there. [startup-fix.patch](startup-fix.patch) moves those lines to where a tapped notification is handled. It is separate from the AnyRecall patch, and `git apply` takes the two in either order.

## Limits

- Each link opens a new browser tab. Back closes it and returns to INSIIT; a student who switches apps instead leaves the tab open.
- An announcement's image is not saved, only its text.
- If AnyRecall is installed, Android may open the link in the installed app or in the default browser. They share one library when AnyRecall was installed from that browser.
- On an iPhone, AnyRecall added to the Home Screen has [its own storage, apart from Safari's](https://webkit.org/tracking-prevention/). A note saved in Safari is not in that library unless Auto-sync is on in both. INSIIT supports Android today.
