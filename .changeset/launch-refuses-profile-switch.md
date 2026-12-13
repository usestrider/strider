---
"@usestrider/browser": minor
---

A launch now fails with `InvalidInput`, before the browser starts, when `args` names the browser's profile:
`--user-data-dir` on Chromium, `-profile` or `-P` on Firefox, and `--profile-dir` on WebKit. A Chromium launch
profile's `args` are checked too. The launch manages the profile, so before this the directory named in `args`
went unused without a word: on Chromium and Firefox, the launch's own copy of the switch won, and on WebKit,
MiniBrowser ignores `--profile-dir` in the automation mode a launch uses. An argument spelled as one of these
switches is refused even where it would be the value of the option before it; join such a value to its option with
`=` (`--cookies-file=--profile-dir`). Only on Chromium does the check stop at `--`, so there an argument after it
isn't checked; on Firefox and WebKit it still is.

To keep a profile directory, pass `userDataDir` in place of the switch:

```ts
// Before: args: ["--user-data-dir=/home/ada/profiles/shop"]
Chromium.layer({ executablePath: "/usr/bin/chromium", userDataDir: "/home/ada/profiles/shop" })
```
