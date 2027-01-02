---
"@usestrider/browser": patch
---

On Firefox, notice a page restored from the back/forward cache by its own `history.back()`, `forward()`, or `go()`. `page.url` stayed on the page left, and evaluations timed out. The page's routes also missed what the restored page's iframes requested. A `goto` that such a traversal overtakes now fails with `NavigationSuperseded`.
