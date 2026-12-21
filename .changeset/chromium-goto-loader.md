---
"@usestrider/browser": patch
---

Fix Chromium page and frame `goto` waiting for the wrong navigation when Chromium rewrites the requested URL. For example, `page.goto("chrome://version")` now settles when `chrome://version/` commits.

Fix subsequent reloads and history moves timing out after Chromium acknowledges a command without starting a navigation and the caller stops waiting.

Fix a Chromium reload timing out when the reload before it was interrupted before it started and Chromium merges the two into one navigation.
