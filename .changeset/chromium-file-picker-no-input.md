---
"@usestrider/browser": patch
---

On Chromium, a picker no file input backs, such as one `showOpenFilePicker()` opens, is no longer reported as a file
chooser. Chromium reported it without an input and had already rejected the page's call with an `AbortError`, so
`FileChooser.next` resolved for a chooser no handler could answer, and a handler's files went nowhere. Choosers
opened by a file input are reported as before.
