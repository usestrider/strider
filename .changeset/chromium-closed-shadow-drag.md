---
"@usestrider/browser": patch
---

On Chromium, HTML drags starting from a draggable element or text selection inside a closed shadow root, or from a
draggable host with a closed shadow root (including drags started on a slotted light-DOM child or whose `dragstart`
calls `stopPropagation()` on the host or a bubbling ancestor such as `document`), now wait for Chromium's drag
interception, fire `dragenter` while held, and drop reliably with `dragTo` and `page.mouse`, including in nested closed
shadow roots, scrolled documents, cross-site iframes, and closed roots reused after `document.open()`. Abandoned drags
whose `dragstart` handler removes or hides a closed-shadow source still finish without waiting; when the `dragstart`
source is not already confirmed by containing the pressed node, stopping `dragstart` in capture on the host or a closed
root, or via `stopImmediatePropagation()` on a pre-existing host listener, falls back without waiting.
