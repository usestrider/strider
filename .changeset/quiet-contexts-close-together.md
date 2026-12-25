---
"@usestrider/browser": patch
---

When the browser has stopped answering, closing a scope with several contexts it created no longer waits for each in
turn: once one has stopped waiting, the others start and are waited for together. On Chromium, with the default budget,
three contexts with a page each now take about 90 s, not 180 s. The download folder and client certificate proxy of a
context made before its scope closes still go only after that context's removal has ended or stopped waiting. If the
scope closes while the browser is still making the context, they go first, and the context is removed once it exists.
After one context has stopped waiting, a finalizer added between two of them may run before the later one has ended.
