---
"@usestrider/browser": patch
---

When the browser has stopped answering, closing a scope with several contexts it created no longer waits for each in
turn: once one has stopped waiting, the others start and are waited for together. On Chromium, with the default budget,
three contexts with a page each now take about 90 s, not 180 s. Each context's download folder and client certificate
proxy still go only after that context's removal has ended or stopped waiting. After one context has stopped waiting, a
finalizer added between two of them may run before the later one has ended.
