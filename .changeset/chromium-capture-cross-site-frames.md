---
"@usestrider/browser": patch
---

On Chromium, a screenshot waits for each frame from another site, which draws in a process of its own, to draw the page's current state before capturing, so the capture's style and masks, and what the page just changed there, appear in those frames. A frame Chromium doesn't draw, off screen or not displayed, isn't waited for.
