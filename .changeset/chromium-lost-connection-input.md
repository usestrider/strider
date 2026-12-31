---
"@usestrider/browser": patch
---

On Chromium, an action or device input whose connection to the browser is lost before it is answered now fails with `TargetGone`, with `ConnectionLost` as the reason, instead of reporting success. The page may still be running, with a key or button held.
