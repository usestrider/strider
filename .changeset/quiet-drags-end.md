---
"@usestrider/browser": patch
---

On Chromium, an HTML drag could be left open, and the page then received no further mouse or key input, although the
calls succeeded. That happened when an `Escape` canceling a drag was interrupted while the page handled `dragleave`,
and a key press was also lost after a drag that Chromium announced only once the mouse was released. Strider now
cancels such a drag before sending the next input, and that input fails if Chromium doesn't answer the cancellation
in time. A mouse release interrupted while the drag was entering its target now drops it when sent again, unless the
cross-site iframe the drag was pressed in has since gone or loaded another document, which ends the drag without a
drop.
