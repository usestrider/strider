---
"@usestrider/browser": patch
---

On Firefox, a `reload` or `goto` sent just after another load of the same URL, such as one the page started, no longer
fails as `NavigationSuperseded` or succeeds on the earlier load's page. It returns its own document.
