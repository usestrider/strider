---
"@usestrider/browser": patch
---

On Chromium, after `page.back()` restores a page from the back/forward cache, the redirect of a request still in flight from before is attributed to what sent it now. `page.route` and context routes missed the redirect of a restored iframe's request, and a restored dedicated worker's redirect was reported as the main frame's.
