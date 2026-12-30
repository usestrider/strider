---
"@usestrider/browser": patch
---

On Chromium, `tap()` no longer times out when the page's `touchstart` handler navigates the page, and the page keeps
receiving `touchstart` and `touchend` from later taps. Chromium can drop a touch end sent after the page has seen the
touch start, so a tap now sends both at once.
