---
"@usestrider/browser": minor
---

Launching stock WebKit (`WebKit.layer`, `WebKit.layerConfig`, or `strider start --webkit`) now refuses `userDataDir`
with `BrowserError` (`Reason.Unsupported`, `capability: "userDataDir"`, `backend: "WebKit"`) before creating the
directory or starting MiniBrowser. WebKitGTK's `MiniBrowser --automation` unconditionally uses an ephemeral network
session, so `userDataDir` previously accepted the path without persisting cookies or storage, taking a profile lock, or
failing on an unwritable directory. `--profile-dir` in `args` remains refused with `InvalidInput`, and its hint now
points to `StorageState` and `WebKit.layerAttach` instead of `userDataDir`. When `strider start --webkit` omits
`--user-data-dir`, the CLI now passes the session's `profile/` directory as `temporaryDirectory` instead of
`userDataDir`.

**What breaks:** Calls that pass `userDataDir` to `WebKit.layer` or `WebKit.layerConfig`, or pass `--user-data-dir` to
`strider start --webkit`, now fail immediately with `BrowserError` (`Reason.Unsupported`) instead of launching with an
ephemeral session.

**How to migrate:**
- Use `StorageState` (or `strider state save` / `strider start --state`) to reuse cookies and storage across stock
  WebKit sessions.
- Use `temporaryDirectory` to choose where launched MiniBrowser processes create their temporary XDG directories.
- Use `WebKit.layerAttach` (or `strider start --attach`) with an externally started browser launched with
  `--profile-dir` when a persistent profile is required.
