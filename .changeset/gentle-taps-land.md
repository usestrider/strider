---
"@usestrider/browser": patch
---

On Firefox, a `tap` whose `touchstart` handler closes the page now always completes, where it sometimes failed with
`TargetGone`, and failed nearly every time from a cross-site iframe. So do a `tap` or `click` with `modifiers` whose
input closes the page, which failed with `TargetGone`.
