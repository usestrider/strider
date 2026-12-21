---
"@usestrider/browser": patch
---

Fix Chromium reloads timing out after a failed load or an empty HTTP 404. Reloading now returns the browser's navigation outcome.
