---
"@usestrider/browser": minor
---

On Chromium, a picker no file input backs, such as one `showOpenFilePicker()` opens, is no longer reported as a file
chooser. Chromium reported it without an input and had already rejected the page's call with an `AbortError`, so
`FileChooser.next` resolved for a chooser no handler could answer, and a handler's files went nowhere. Choosers
opened by a file input are reported as before. Breaking: on Chromium, `FileChooser.next` no longer resolves and a
declared `FileChooser.handle` handler no longer runs for such a picker; don't wait for a chooser from one, since the
page's call is rejected with an `AbortError`.
