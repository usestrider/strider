---
"@usestrider/browser": patch
---

On Chromium, the end of a fetch from a cross-site iframe's dedicated worker is reported when the server answers as the
iframe's page is being left for the back/forward cache.
