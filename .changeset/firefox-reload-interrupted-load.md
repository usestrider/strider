---
"@usestrider/browser": patch
---

Firefox: a `goto` or `reload` sent just as an earlier load is interrupted waits for its own document and response
instead of returning the earlier document, and where Firefox drops it for that document, fails with
`NavigationSuperseded`. A page that can't answer, as under an open dialog, still leaves it to its deadline.
