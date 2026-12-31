---
"@usestrider/browser": patch
---

Firefox: a `goto` or `reload` sent just as an earlier load is interrupted no longer times out or returns the earlier
document. It waits for its own document and response, or, where Firefox drops it for the earlier document, fails with
`NavigationSuperseded`.
