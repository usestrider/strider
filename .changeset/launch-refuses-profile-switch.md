---
"@usestrider/browser": minor
---

A launch now fails with `InvalidInput`, before the browser starts, when `args` names the browser's profile:
`--user-data-dir` on Chromium, `-profile` or `-P` on Firefox, and `--profile-dir` on WebKit. A Chromium launch
profile's `args` are checked too. The launch manages the profile, so before this the browser went on using the
launch's profile and the directory named in `args` went unused without a word. Arguments are read as each browser
reads them: a value after `--`, or the value of a WebKit option that takes the next argument, isn't a switch.

To keep a profile directory, pass `userDataDir` in place of the switch:

```ts
// Before: args: ["--user-data-dir=/home/ada/profiles/shop"]
Chromium.layer({ executablePath: "/usr/bin/chromium", userDataDir: "/home/ada/profiles/shop" })
```
