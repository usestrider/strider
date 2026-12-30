---
"@usestrider/browser": patch
---

Fix routes on Chromium missing the requests of an iframe that navigates from another site to its page's own site. The page's `"request"`, `"response"`, and `"auth"` routes now cover the new document, and `"request"` routes cover it from its first request, except for a `srcdoc`, `blob:`, or `about:blank` document.
