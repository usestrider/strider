---
"@usestrider/browser": patch
---

On stock WebKit, `fill`, `focus`, `press`, `pressSequentially`, and `selectText` now focus an element in a
cross-origin frame: the step that focuses it runs as a user gesture, which WebKit requires there. On Firefox and stock
WebKit, a `fill` whose editing command inserted nothing now fails with `BackendFailure` (`method: "insertText"`)
instead of succeeding with the element unchanged.
