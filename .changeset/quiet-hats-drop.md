---
"@usestrider/browser": patch
---

On Chromium, no longer send an extra mouse release after a `mouse.hold` ends a drag whose `drop` the page didn't
answer in time. A page reloaded or navigated by then saw it as a `pointerup` and `mouseup`. Nor is a button's
release sent to the page after the cross-site iframe it was dragging in crashed or went away as it was released.
