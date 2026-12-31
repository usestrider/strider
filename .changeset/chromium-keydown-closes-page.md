---
"@usestrider/browser": patch
---

On Chromium, `press` and `page.keyboard.press` now always complete when the `keydown` of the key asked for closes the page, and so does `pressSequentially` when its last character's does. They sometimes failed with `TargetGone`, though the page got the key.
