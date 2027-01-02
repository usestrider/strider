---
"@usestrider/browser": patch
---

On one connection, every handle with control of the same page or context now shares its clock. Taking control of a
page or context again, or inspecting a page, no longer loses track of an installed clock, and a clock installed with control of just a page
now reaches a document `page.back()` restores.
