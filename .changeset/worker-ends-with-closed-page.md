---
"@usestrider/browser": patch
---

A dedicated worker whose page is closed ends with the page's `PageClosed` and the reason `page.close` was given, on
Chromium and stock WebKit as on Firefox. The browser ends the worker's session before the page's, and the Chromium
and stock WebKit adapters gave the worker's realm `RealmDestroyed` unless the page had already ended; they now give it
the closing page's reason, as they do for the page's own realms. On Chromium the same holds for an out-of-process
frame's realms that end while their page closes.
