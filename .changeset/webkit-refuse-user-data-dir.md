---
"@usestrider/browser": minor
---

Launching stock WebKit (`WebKit.layer`, `WebKit.layerConfig`, or `strider start --webkit`) now refuses `userDataDir`
with `BrowserError` (`Reason.Unsupported`, `capability: "userDataDir"`, `backend: "WebKit"`) before creating the
directory or starting MiniBrowser. WebKitGTK's `MiniBrowser --automation` unconditionally uses an ephemeral network
session, so `userDataDir` previously accepted the path without persisting cookies or storage, taking a profile lock, or
failing on an unwritable directory. `--profile-dir` in `args` remains refused with `InvalidInput`. Both refusals now
explain how to reuse cookies and storage or attach to an existing profile. When `strider start --webkit` omits
`--user-data-dir`, the CLI now passes the session's `profile/` directory as `temporaryDirectory` instead of
`userDataDir`.

**What breaks:** Calls that pass `userDataDir` to `WebKit.layer` or `WebKit.layerConfig`, or pass `--user-data-dir` to
`strider start --webkit`, now fail immediately with `BrowserError` (`Reason.Unsupported`) instead of launching with an
ephemeral session.

**How to migrate:**
- Clicking and typing require a launched MiniBrowser. Use `StorageState` (or `strider -s <session> state save <file>`
  and `strider start --name <name> --webkit <MiniBrowser> --state <file>`) to reuse cookies and storage between launches.
- Use `temporaryDirectory` to choose where launched MiniBrowser processes create their temporary XDG directories.
- To inspect or navigate a persistent profile, start MiniBrowser outside Strider with `--profile-dir` and attach to
  its inspector HTTP endpoint with `WebKit.layerAttach` or `strider start --name <name> --attach <endpoint>`.
