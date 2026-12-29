# AnyRecall opened from a real INSIIT build on a phone, 29 December 2026

The task ([issue 81](https://github.com/rajmodi8905/cs437-Last_3_Brain_Cells-hack/issues/81)): build INSIIT for an Android phone, apply [anyrecall.patch](../integration/insiit/anyrecall.patch), and find out whether AnyRecall opens from it with the right text. The branch `test/insiit-on-a-phone` starts from `ec3272b`, the head of PR 79.

**Result:** the tile and both Save buttons work on the phone, and every text that fits in a note arrived unchanged. One fault in the patch is fixed. One fault in AnyRecall is open: when it is installed on the home screen, a link from INSIIT throws away a note that is not saved yet. INSIIT's own source at `1b24e08` does not start, with or without the patch, and needs a fix of its own.

**After this test**, on the same day, AnyRecall was changed to keep a started note when its page closes. That is tested in desktop Chromium, not yet on the phone; the results below are from before the change.

## Phone, computer and versions

| What              | Version                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------- |
| Phone             | Motorola moto g85 5G, Android 16 (`W1UOS36H.35-39-11`), security patch of 1 November 2026     |
| Browser           | Chrome 159.0.8154.112, the phone's default                                                    |
| INSIIT            | 3.3.0 (version code 18), commit `1b24e08`, a debug build for `arm64-v8a`                      |
| AnyRecall         | `ec3272b`, from `docker compose up --build --wait`, Docker Engine 29.7.2                      |
| Build computer    | Windows 11, Temurin JDK 17.0.21.1, Android Platform 36, Build-Tools 36.0.0, NDK 27.1.12297006 |
| Node (for INSIIT) | 22.19.0                                                                                       |

The phone reached the computer over USB with `adb reverse`, AnyRecall at `http://localhost:4600`. INSIIT was signed in with an IITGN Google account through a Firebase project made for this test.

INSIIT's public server had two short announcements and no events. One real announcement was saved. For the rest, a small stand-in on the computer served made-up announcements and events. Buttons were pressed with touches sent by `adb`. The text was then read out of AnyRecall's form and compared; for announcements a script compared it character by character.

## INSIIT without the patch

- **It builds.** The first build took 23 minutes.
- **It does not start.** Every start ended in `Property 'notification' doesn't exist`, before the first screen. INSIIT's commit `2eb95bf` (30 November 2026) put code for a tapped notification in the body of `RootNavigator`, where there is no notification. This is the TypeScript error in `RootNavigator.tsx`, line 44, that was already known.
- [startup-fix.patch](../integration/insiit/startup-fix.patch) moves that code into the function that handles a tapped notification. INSIIT then starts, signs in and shows its screens, and TypeScript reports no error. Tapping a notification was not tried. Everything below ran with this fix.

<img src="screenshots/insiit-phone-startup-error.png" width="200" alt="INSIIT's error screen: Property 'notification' doesn't exist, RootNavigator.tsx line 44">

## With the patch

| Step                                                        | Result | What was seen                                                                                  |
| ----------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------- |
| AnyRecall tile on Home                                      | Pass   | Opens AnyRecall's library in Chrome                                                            |
| First-time student                                          | Pass   | The welcome, then the offer to sign in with IITGN Google                                       |
| Returning student                                           | Pass   | The library, without the welcome. After **Not now** the offer does not come back               |
| Save a real announcement                                    | Pass   | Title, text and date. The poster's email address is not passed on                              |
| `&`, `#`, `₹`, `%`, `+`, quotes, `<b>`, a link, line breaks | Pass   | Unchanged                                                                                      |
| Hindi and Gujarati                                          | Pass   | Unchanged                                                                                      |
| Emoji, also joined ones and flags, blank lines and a tab    | Pass   | Unchanged                                                                                      |
| Announcements of 5,000 and 19,000 characters                | Pass   | Complete                                                                                       |
| Announcement of 30,000 characters                           | Pass   | The first 20,000 characters, and the student is told                                           |
| Title of 177 characters                                     | Pass   | The first 120 characters                                                                       |
| Event with a place and a description                        | Pass   | Title, place, date, time and description                                                       |
| Event without a description                                 | Pass   | Title, place, date and time                                                                    |
| Event without a place                                       | Failed | The note began with an empty `Where:`. Fixed, and it passes now                                |
| A link while another note is not saved yet                  | Pass   | It opens in a new tab. The started note stays in its own tab                                   |
| Back                                                        | Pass   | Returns to INSIIT, and the tab closes                                                          |
| Airplane mode, and AnyRecall's server out of reach          | Pass   | The link opens and the note is saved                                                           |
| Largest system text (2.0)                                   | Pass   | INSIIT's button grows and stays whole. AnyRecall's text keeps its size, and nothing is cut off |
| Phone in dark mode                                          | Pass   | Both stay light and readable. INSIIT is set to light in its `app.json`                         |
| INSIIT's own Dark Slate theme                               | Pass   | The Save button takes the theme's colours                                                      |

<img src="screenshots/insiit-phone-home.png" width="200" alt="INSIIT on the phone with the AnyRecall tile under Services"> <img src="screenshots/insiit-phone-event-dark.png" width="200" alt="A made-up event in INSIIT's dark theme with Save to AnyRecall"> <img src="screenshots/insiit-phone-long-note.png" width="200" alt="AnyRecall's Add screen saying that only the first 20,000 characters fit">

### With AnyRecall on the home screen

Installed from Chrome's menu, AnyRecall opens as an app without an address bar.

| Step                                                                 | Result     | What was seen                                                                                       |
| -------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| Open it from its icon                                                | Pass       | The same library as in Chrome, with all 10 notes                                                    |
| Which app a link opens in                                            | Pass       | Android asks: AnyRecall or Chrome. A site with its own HTTPS address may open without this question |
| Save an event, choose AnyRecall                                      | Pass       | The filled-in note opens in the installed app, and Back returns to INSIIT                           |
| Write a note, switch to INSIIT and back with the icons               | Pass       | The note is still there                                                                             |
| Write a note, switch to INSIIT, press a Save button there            | **Failed** | The new note replaces the started one. AnyRecall does not ask, and the started note is gone         |
| Open AnyRecall from its icon, write a note, press the tile in INSIIT | **Failed** | The library opens, and the started note is gone                                                     |

Chrome opens each link to an installed app in a new page and closes the page before it. AnyRecall keeps a started note only in the memory of that page, so its question whether to replace the note never comes. S17 says that a link never replaces something the student has started unless they choose it. In a browser tab this holds, because the link opens in another tab.

### What was found

| Found                                                                                                       | Outcome                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| INSIIT leaves an event's place empty when it has none, and the note then began with `Where:` and nothing    | Fixed in the patch, with a new test in `tests/app/insiit-patch.test.ts` that fails without the fix                                       |
| With AnyRecall installed, a link or the tile throws away a note that is not saved yet                       | Changed after this test, to be repeated on the phone: [issue 84](https://github.com/rajmodi8905/cs437-Last_3_Brain_Cells-hack/issues/84) |
| INSIIT does not start                                                                                       | [startup-fix.patch](../integration/insiit/startup-fix.patch), for INSIIT's maintainers                                                   |
| A student who returns to INSIIT by switching apps, not with Back, leaves a tab open. Each save adds another | Not changed. Added to the limits in the [INSIIT guide](../integration/insiit/README.md)                                                  |

## Not tried

- Links to an installed AnyRecall on a real HTTPS address.
- Google's sign-in page for AnyRecall. The local server has only the development sign-in, and the offer's button was not pressed.
- A release build of INSIIT. Those ask INSIIT's update server for newer code when they start, which could replace a patched build's code.
- An iPhone.
