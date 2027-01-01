---
"@usestrider/browser": patch
---

On Chromium, what a dedicated worker logged, and the exceptions it threw, are no longer reported again each time
`page.back()` restores its page.
