---
"@usestrider/browser": patch
---

Add a `reason` option to `page.close`. The text goes on the page's `Target.PageClosed` as `reason`, and its message
quotes it, so an operation the close interrupts, such as an expectation still waiting, fails with
`TargetGone` saying why the page closed. `runBeforeUnload` is now optional, defaulting to `false`, so
`page.close({ reason })` needs nothing else.
