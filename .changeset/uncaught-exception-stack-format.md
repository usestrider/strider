---
"@usestrider/browser": patch
---

`UncaughtException.stack` is written in one format on every backend, V8's: a script's top-level frame reads `at url:line:column` rather than `at <anonymous> (…)` on Firefox and `at global code (…)` on WebKit, and WebKit's `stackTrace` (and a script-started request's cause) leaves that frame unnamed, as Chromium and Firefox do. On Chromium, an exception thrown by a script from another origin now has a `stack`, written from its frames. A thrown value that isn't an `Error`, such as a string, has no `stack` on Firefox, or on Chromium where it sends the thrown value. Stock WebKit, and Chromium for a script from another origin loaded without CORS or a timer started by code that `page.evaluate` or `page.evaluateInMainWorld` ran, don't send the thrown value, so there every exception with frames has a `stack`, whatever was thrown; the new capability `exceptions.thrownValue` says which.
