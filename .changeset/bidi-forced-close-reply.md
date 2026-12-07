---
"@usestrider/browser": patch
---

On Firefox, closing a page without `runBeforeUnload` now waits for the browser's reply to `browsingContext.close`, as
it does on Chromium and stock WebKit, so a slow release's warning says whether Firefox answered the close rather than
always saying it did. `Page.close`'s `Timeout` hint now says whether the browser answered a close without
`runBeforeUnload`, when the page hadn't ended by the deadline.
