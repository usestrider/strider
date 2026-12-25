---
"@usestrider/browser": minor
---

`fill` and `clear` now fail with `BackendFailure` when nothing went in or was deleted because the page moved the focus
off the field to something that takes no text, such as a button, or removed it with `blur()`. Where the page moves the
focus to another field they still succeed, except a field in a frame, where the action can fail although that field
changed. Before, they
succeeded on Chromium and Firefox with the field unchanged, mostly in a `contenteditable` element, and on Chromium in an
input or textarea too. Where an earlier listener of the page's hides that it canceled the input, and also moves the
focus to something that takes no text, the action now fails as well.
