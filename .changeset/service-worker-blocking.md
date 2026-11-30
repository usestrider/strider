---
"@usestrider/browser": patch
---

Add `Emulation.serviceWorkers`, `"allow"` or `"block"`. Under `"block"`, a document loaded in scope can't register a
service worker: `navigator.serviceWorker.register` rejects with a `SecurityError`, in its frames of other origins
too, and its requests and navigations go to the network. On Chromium it can be declared at any time, with `emulate`
on a context or page, and also sends requests past a worker already registered until its scope closes. Firefox
accepts it only in a new context's options and refuses it elsewhere with `Unsupported`; WebKit refuses it
everywhere. The capabilities `emulation.serviceWorkers` and `emulation.serviceWorkers.existing` say which applies.
