---
"@usestrider/browser": patch
---

On Chromium, `tap()` no longer times out when the page's `touchstart` handler navigates the page, and the page keeps
receiving `touchstart` and `touchend` from later taps. Chromium can drop a touch end that is still waiting when the
page navigates, so a tap now sends it without waiting for the touch start's answer.
