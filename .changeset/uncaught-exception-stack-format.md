---
"@usestrider/browser": patch
---

`UncaughtException.stack` is written in one format on every backend, V8's: a script's top-level frame reads `at url:line:column` rather than `at <anonymous> (…)` on Firefox and `at global code (…)` on WebKit, and WebKit's `stackTrace` (and a script-started request's cause) leaves that frame unnamed, as Chromium and Firefox do. On Chromium, an exception thrown by a script from another origin now has a `stack`, written from its frames. A thrown value that isn't an `Error`, such as a string, has no `stack` on any backend.
