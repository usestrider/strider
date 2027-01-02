---
"@usestrider/browser": patch
---

On Chromium, `Browser.reclaim` could report a live page as gone while a response still awaited its headers.
