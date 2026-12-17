---
"@usestrider/browser": patch
---

On Chromium, a click, tap, or other guarded pointer action on a link whose server is slow to answer now returns once
the navigation starts, instead of waiting for the response and failing at its deadline when none comes.
