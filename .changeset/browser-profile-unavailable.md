---
"@usestrider/browser": minor
---

Added `Browser.ProfileUnavailable` (`{ path, hint, cause? }`) to `Browser.BrowserErrorReason` for pre-spawn profile filesystem failures across all launchers, replacing `Browser.ConnectionFailed` (`stage: "refused"`) at four sites:

- Creating or resolving a `userDataDir` before starting Chromium, Firefox, or WebKit.
- Creating a temporary profile in `temporaryDirectory` or the system temporary directory.
- Reading `user.js` or `prefs.js`, restoring leftover `prefs.js`, or writing `user.js` before starting Firefox, with accurate read, restore, and write hints and file paths.
- Reading an existing `DevToolsActivePort` before starting port-mode Chromium.

An already-existing unwritable `userDataDir` on Chromium still spawns and reports the browser's exit rather than `ProfileUnavailable`.
