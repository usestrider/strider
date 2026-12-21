---
"@usestrider/browser": patch
---

Fix Chromium page and frame `goto` waiting for the wrong navigation when Chromium rewrites the requested URL. For example, `page.goto("chrome://version")` now settles when `chrome://version/` commits.

Fix subsequent reloads and history moves timing out after Chromium acknowledges a command without starting a navigation and the caller stops waiting.

Fix Chromium reloads being reported as superseded when an interrupted reload of the same URL starts late with a different cache mode.
