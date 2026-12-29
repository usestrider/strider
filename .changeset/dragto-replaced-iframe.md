---
"@usestrider/browser": patch
---

On Chromium, a drag into a cross-site iframe that the page replaces or removes before the browser answers no longer waits out its deadline. This covers `dragTo` and moves and releases of `page.mouse` with a button held.
