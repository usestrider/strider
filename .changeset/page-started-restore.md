---
"@usestrider/browser": patch
---

On Firefox, notice a page restored from the back/forward cache by its own `history.back()`, `forward()`, or `go()`. `page.url` stayed on the page left, and evaluations timed out. A `goto` that such a traversal overtakes now fails with `NavigationSuperseded`.
