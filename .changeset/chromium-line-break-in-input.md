---
"@usestrider/browser": patch
---

On Chromium, `fill("\n")` and `keyboard.insertText("\n")` into a single-line input now replace the selected text, so a
filled input ends empty, and no longer submit its form. They kept the old value and pressed Enter, unlike Firefox and
stock WebKit. The input's `beforeinput` carries `"\r\n"`; textareas and editable content still get `"\n"`. To submit a
form, use `press("Enter")`. One case remains for `insertText`: an input in a closed shadow root under a
`contenteditable="plaintext-only"` element is still sent `"\n"`.
