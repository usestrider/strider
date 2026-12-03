---
"@usestrider/browser": patch
---

A client that connects to a running Chromium now sees the out-of-process frames its pages already have, and the
frames inside them. Chromium leaves such a frame out of its parent's frame tree, so a client that wasn't attached when
the frame was added dropped it and everything under it; the frame is now added under the parent its target names.
