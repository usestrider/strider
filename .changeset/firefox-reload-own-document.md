---
"@usestrider/browser": patch
---

On Firefox, a `reload` or `goto` sent just after another load of the same URL, such as one the page started, no longer
fails as `NavigationSuperseded` or succeeds on the earlier load's page. It returns its own document. On a browser
connected to rather than launched, a `goto` or `reload` that waits only for the commit, as both do by default, can take
up to about 40 ms longer on Linux.
