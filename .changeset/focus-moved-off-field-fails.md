---
"@usestrider/browser": minor
---

`fill` and `clear` now fail with `BackendFailure` when nothing went in or was deleted because the page moved the focus
off the field to something that takes no text, such as a button or a frame, or removed it with `blur()`. Before, they
succeeded on Chromium and Firefox with the field unchanged, mostly in a `contenteditable` element, and on Chromium in an
input or textarea too. Where an earlier listener of the page's hides that it canceled the input, and also moves the
focus off, the action now fails as well.
