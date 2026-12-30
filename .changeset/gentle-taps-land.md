---
"@usestrider/browser": patch
---

On Firefox, a `tap` whose `touchstart` handler closes the page now always completes, where it sometimes failed with
`TargetGone`, and failed nearly every time from a cross-site iframe. So do a `tap` with `modifiers` whose `touchstart`
closes the page and a `click` with `modifiers` whose release closes it, which failed with `TargetGone`.
