---
"@usestrider/browser": patch
---

An action or device input on Chromium or Firefox whose connection to the browser is lost before it is answered now fails with `TargetGone`, with `ConnectionLost` as the reason. It could report success: on Chromium with its last input unanswered, and on Firefox after a tap's touch down, or after a click whose modifier was still to be released. The page may still be running, with a key or button held. Stock WebKit never reported success there, but now fails with the same error instead of `BackendFailure`.
