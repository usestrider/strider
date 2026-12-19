---
"@usestrider/browser": patch
---

Fix timeouts when launched stock WebKit returns large replies, such as a 100 MiB string from `page.evaluateInMainWorld`. The inspector now assembles split replies once, avoiding repeated copies of the bytes it has already received.
