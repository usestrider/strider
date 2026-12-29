---
"@usestrider/browser": patch
---

On Chromium, `dragTo` from an element in a cross-site iframe now presses in that iframe. Where hovering the element made
the page replace the iframe, the drag could succeed with nothing pressed, or time out. It now presses the element or
fails, saying whether the press landed is unknown.
