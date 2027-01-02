---
"@usestrider/browser": patch
---

A page's or a context's clock is now the same through every handle of it. Taking control of a page or context again,
or inspecting a page, no longer loses track of an installed clock, and a clock installed with control of just a page
now reaches a document `page.back()` restores.
