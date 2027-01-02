---
"@usestrider/browser": minor
---

On one connection, every handle with control of the same page or context now shares its clock. Taking control of a
page or context again, or inspecting a page, no longer loses track of an installed clock, and a clock installed with
control of just a page now reaches a document `page.back()` restores.

A second `install` on a page or context that already has a clock now fails with `Conflict` through every handle, where
it succeeded through another one. To install another clock, run `remove` on the one `install` returned first; to move
the installed clock, use `adjust` or `setTime`.
