---
"@usestrider/browser": patch
---

A dedicated worker whose page Strider closes, with `page.close`, the page's scope, or its context's removal, ends with
the page's `PageClosed` and the reason `page.close` was given, on Chromium and stock WebKit as on Firefox. The browser
ends the worker's session before the page's, and the Chromium and stock WebKit adapters gave the worker's realm
`RealmDestroyed` unless the page had already ended; they now give it the closing page's reason, as they do for the
page's own realms. On Chromium the same holds for an out-of-process frame's realms that end while their page closes.
A page that closes itself with `window.close()` can still end its worker with `RealmDestroyed` on Chromium and stock
WebKit, which end the worker before they report the page's close.
