---
"@usestrider/browser": patch
---

On Chromium, a key press whose `keydown` closes its page now always completes, as in `press`, `pressSequentially`, and `page.keyboard.press`. It sometimes failed with `TargetGone`, though the page got the key.
