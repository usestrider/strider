---
"@usestrider/browser": patch
---

On Chromium, `page.screenshot({ scale: "css" })` now captures the entire visible viewport at its current scroll position,
including any visible scrollbars.
