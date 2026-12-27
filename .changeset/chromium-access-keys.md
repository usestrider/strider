---
"@usestrider/browser": patch
---

On Chromium, a key pressed with the access key modifiers now activates the element whose `accesskey` it is, as a
person's key press does: `Alt` on Linux and Windows, and `Control+Alt` on macOS, with or without `Shift`. The page got
the `keydown` before and nothing else happened.
