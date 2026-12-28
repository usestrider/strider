---
"@usestrider/browser": patch
---

Fix pointer actions in an iframe that succeeded although nothing reached the target. When the iframe moved just before
the press, so that the parent page got it, and the parent then removed or replaced the iframe, the gesture wasn't sent
again if the parent page hid its `pointerdown` events, or, for a click on Firefox, if another mouse button was held. It
is sent again now.
