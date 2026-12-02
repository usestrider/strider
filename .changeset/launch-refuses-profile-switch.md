---
"@usestrider/browser": minor
---

A launch now refuses a switch in `args` that names the profile directory, with `InvalidInput` before the browser starts: `--user-data-dir` on Chromium, `-profile` or `-P` on Firefox, and `--profile-dir` on WebKit. The launch passes its own profile switch, and the browser read only one copy, so the caller's directory went unused without a word. Use the `userDataDir` launch option instead.
