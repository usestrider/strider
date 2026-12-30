---
"@usestrider/browser": patch
---

On Chromium, a page that `page.back()` or `page.forward()` restores from the back/forward cache now lists its iframes in `page.frames` as the call returns, and locators and evaluations work in them again. While a dialog is open the call doesn't wait for them, and they are listed once it is handled.

On Chromium and Firefox, a restored page's `page.status` now says its document is `complete`, where it stayed `loading` and a wait for `complete` timed out.

On Firefox, a restored page whose document Strider never saw, as after connecting to a browser that already has history, is now reported as `Restored` rather than `Committed`, and a wait for `load` returns.
