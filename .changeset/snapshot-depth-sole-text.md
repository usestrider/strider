---
"@usestrider/browser": patch
---

A snapshot taken with `depth` keeps the text of a node at the last level when that text is its only child, as
Playwright does, so a list item or paragraph at the limit is no longer blank. A node there with any other children
still shows none.
