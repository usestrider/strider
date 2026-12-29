---
"@usestrider/browser": patch
---

On a page with a locator handler, an action or assertion no longer waits until the browser's 30-second command
timeout for a page that has stopped answering to end a round of checks. Each command that ends a round early now waits
250 ms at most.
