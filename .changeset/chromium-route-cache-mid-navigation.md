---
"@usestrider/browser": patch
---

Document that on Chromium, a route added while a page is navigating may not keep that new document's earliest
requests out of the HTTP cache: Chromium applies the cache setting only after the document commits, by which time its
first script may have issued requests. Add the route before navigating to be sure.
