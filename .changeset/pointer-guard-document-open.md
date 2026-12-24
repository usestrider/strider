---
"@usestrider/browser": patch
---

A guarded pointer action whose page rewrites a document with `document.open()` before the press, as from a `mousemove`
handler, now stops the press on whatever replaced or covered the target and checks again. Before, the replacement got
the click and the action succeeded.
