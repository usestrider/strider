---
"@usestrider/browser": patch
---

On Chromium, no longer send an extra mouse release after a `mouse.hold` ends a drag whose `drop` the page didn't
answer in time. A page reloaded or navigated by then saw it as a `pointerup` and `mouseup`.
