---
"@usestrider/browser": patch
---

On Firefox, a page that `page.back()` or `page.forward()` restores from the back/forward cache now lists its iframes
again in `page.frames`, and locators and evaluations work in them. A restored page that calls `history.replaceState`
as it shows no longer makes the traversal time out.
