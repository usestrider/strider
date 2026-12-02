---
"@usestrider/browser": patch
---

Launched stock WebKit reports file choosers: `FileChooser.next`, `stream`, `history`, and `handle` work there, and a
handler's files are set on the input that opened the chooser. As on Firefox, the browser cancels the chooser as it
opens, so the input gets a `cancel` event before any decision and the chosen files arrive after it
(`fileChooser`, `partial`). A chooser opened by an input inside a closed shadow root, other than by a script's `click`
or `showPicker`, is reported without its input, and files for it are refused (`fileChooser`); files given by path to an
input that isn't in the document are refused too (`fileChooser.detachedInput`).

On every backend, a handler's decision that the browser refuses now cancels the chooser and is reported as an
`AutoResolution`; it used to leave the chooser undecided and unreported.

On Chromium, a chooser opened by an input in a cross-site frame is now reported and answered; it used to open
unintercepted, so no handler saw it.
