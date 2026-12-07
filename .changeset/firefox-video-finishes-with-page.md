---
"@usestrider/browser": minor
---

On Firefox, a video recording now ends when its page closes or Strider closes the browser, even while the
recording's scope is still open, and its `file` then completes with a readable WebM. Before, `file` never completed
in that case, and a browser closed with a recording running left an empty file. A recording that ends before
Firefox writes its first frame, whose browser ends before the recording is stopped, or that Firefox reports an
error finishing, now fails `file` with `BackendFailure`, and a file with no frame is removed, where `file` used to
complete with the path of a file no player could read.
