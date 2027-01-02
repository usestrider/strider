---
"@usestrider/browser": patch
---

On Chromium, `Browser.reclaim` and `UserContext.reclaim` could report a live page or context as gone while a response still awaited its headers.
