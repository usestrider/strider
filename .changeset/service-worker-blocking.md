---
"@usestrider/browser": patch
---

Add `Emulation.serviceWorkers`, `"allow"` or `"block"`. Under `"block"`, a document loaded in scope can't register a
service worker: `navigator.serviceWorker.register` rejects with a `SecurityError`, in its frames of other origins
too, and its requests and navigations go to the network. On Chromium it can be declared at any time, with `emulate`
on a browser, context, or page, and also sends requests past a worker already registered until its scope closes.
Firefox and WebKit accept it only in a new context's options, and refuse it elsewhere with `Unsupported`. The
capabilities `emulation.serviceWorkers` and `emulation.serviceWorkers.existing` say which applies.
