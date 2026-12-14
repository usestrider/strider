---
"@usestrider/browser": minor
---

On Firefox, `evaluate` waits for a returned thenable that isn't a native promise, as it does on Chromium and WebKit, including what `Promise.resolve` returns on a page that replaces `window.Promise`.

**What breaks:** on Firefox, an awaited `evaluate` that returned such a thenable succeeded at once, a plain one as `{}`. It now waits for the thenable, so one that never settles times out, and one that rejects fails.

**How to migrate:** return a plain object, or one without `then`, to get the old result.
