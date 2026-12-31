---
"@usestrider/browser": minor
---

On Firefox, a popup opened with `window.open()` no longer stops the context's WebSocket routes and exposed bindings.

`script.Source.context` in `@usestrider/browser/bidi-protocol` can now be `null`, which Firefox sends for a popup's
first messages.
