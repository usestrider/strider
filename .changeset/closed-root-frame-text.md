---
"@usestrider/browser": minor
---

`keyboard.insertText` on Firefox and stock WebKit reaches a field in a frame inside a closed shadow root. It inserted
nothing there, or wrote into the text field or editable element the page had selected before. Stock WebKit, where no
child frame says it has the focus, now fails with `Reason.Unsupported` (`frames.contentFrame`) instead of succeeding,
unless the element holding the shadow root takes text itself or is the body.
