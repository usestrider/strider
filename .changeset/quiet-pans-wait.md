---
"@usestrider/browser": patch
---

On a page with a locator handler, an action or assertion no longer waits up to 30 seconds past its deadline when
the page stops responding: Strider now waits up to 250 ms for each command that ends a round of checks. If the
deadline passes just after the page reports what it saw, the error now includes it.
