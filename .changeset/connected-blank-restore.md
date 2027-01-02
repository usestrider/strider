---
"@usestrider/browser": patch
---

On Firefox, notice a page's own `history.back()` to an `about:blank` that was already in the tab's history when Strider connected. `page.url` stayed on the page left, and evaluations timed out.
