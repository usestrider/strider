---
"@usestrider/browser": patch
---

When the browser has stopped answering, closing a scope with several contexts it created now takes about 90 s in all,
with the default budget, not up to a minute or more for each. Each context's download folder and client certificate
proxy still go only after that context's removal has ended or stopped waiting. After one context has stopped waiting, a
finalizer added between two of them may run before the later one has ended.
