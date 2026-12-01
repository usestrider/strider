---
"@usestrider/browser": patch
---

A dialog or file chooser handler's decision is an operation with a span of its own, named `Dialog.handle` or `FileChooser.handle`, on the page. A trace of the page records it as a top-level step after the action that opened the dialog or chooser, with the operations the handler runs nested inside it, and as a failed step when the handler fails or runs out of time.
