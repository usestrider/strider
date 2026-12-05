---
"@usestrider/browser": patch
---

On Firefox, a video recording's `file` now completes when its page closes or Strider closes the browser while the
recording's scope is still open, with a readable WebM, instead of never completing or leaving an empty file. A
recording stopped before Firefox wrote its first frame, or whose browser ended before the recording stopped, now
fails with `BackendFailure` instead of handing back a file no player can read.
