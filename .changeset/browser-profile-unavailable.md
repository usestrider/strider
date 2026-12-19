---
"@usestrider/browser": minor
---

Browser launches now fail with `Browser.ProfileUnavailable` when Strider can't create or resolve a profile directory or read, restore, or write a profile file before the browser starts. This covers both `userDataDir` and temporary profiles.

If you caught `ConnectionFailed` with `stage: "refused"` for profile failures, handle `ProfileUnavailable` on `BrowserError.reason` for those failures now. Use `reason.path` and `reason.hint` to diagnose the failing operation and `reason.cause` for the underlying filesystem error when available.

If Chromium starts with an existing read-only `userDataDir` and exits before it is ready, the launch reports `ProcessExited`.
