---
"@usestrider/browser": patch
---

`page.context.clock.pauseAt`, on a page whose access doesn't give control of its context, now fails with
`NotInstalled` as the clock's other operations do, instead of throwing a `TypeError`.
