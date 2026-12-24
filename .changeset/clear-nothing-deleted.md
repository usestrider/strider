---
"@usestrider/browser": minor
---

`clear()` and `fill("")` now fail with `BackendFailure` (`method: "input"`) on every browser when nothing was deleted
because the element stopped taking text first: the page replaced it, made it read-only or non-editable as it took focus
or in its `keydown` or `beforeinput` handler, or the `editable` check was turned off for a read-only field. They
reported success, leaving the text in place. Clear the element the page settles on, or wait for it to be ready, before
clearing it; to have the page's own handler change the text, cancel `beforeinput`.
