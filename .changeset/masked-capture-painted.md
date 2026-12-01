---
"@usestrider/browser": patch
---

A screenshot with masks, a hidden caret, or a `style` now waits until each frame it drew into has rendered what it drew before taking the image, and until each has rendered without it before returning. On Chromium, a cross-site iframe renders in a process of its own, so its masks could be missing from the image, or still show in the next capture that drew nothing.
