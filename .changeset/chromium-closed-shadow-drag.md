---
"@usestrider/browser": patch
---

On Chromium, HTML drags starting from a draggable element or text selection inside a closed shadow root, or from a
draggable host with a closed shadow root, now wait for Chromium's drag interception, fire `dragenter` while held, and
drop reliably with `dragTo` and `page.mouse`, including in nested closed shadow roots, scrolled documents, and
cross-site iframes. Abandoned drags whose `dragstart` handler removes or hides a closed-shadow source still finish
without waiting.
