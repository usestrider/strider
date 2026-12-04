---
"@usestrider/browser": patch
---

On Firefox, `evaluate` waits for a returned thenable that isn't a native promise, as it does on Chromium and WebKit, including what `Promise.resolve` returns on a page that replaces `window.Promise`.
