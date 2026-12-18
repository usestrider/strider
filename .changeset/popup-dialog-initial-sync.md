---
"@usestrider/browser": patch
---

On Chromium, a script that opens a popup and raises a dialog in it while the context's network is recorded now returns: the popup's dialog reaches the dialog policy while the popup is still being set up, rather than waiting for a reply Chromium doesn't send until the dialog closes.
