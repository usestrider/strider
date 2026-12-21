---
"@usestrider/browser": patch
---

Fix Chromium page and frame `goto` waiting for the wrong navigation when Chromium rewrites the requested URL. For example, `page.goto("chrome://version")` now settles when `chrome://version/` commits.
