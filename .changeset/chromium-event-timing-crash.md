---
"@usestrider/browser": patch
---

On Chromium, an input event such as a click can no longer crash a page's renderer, and every page that shares it,
while Chromium times how long the page took to respond. Chromium 155 to 160 can do so with
`EventTimingIgnorePresentationTimeFromUnexpectedFrameSource` on, as Chrome for Testing has it, so `LaunchProfile.automation`
and `LaunchProfile.concurrent` now launch Chromium with it in `--disable-features`. `LaunchProfile.stock` adds
nothing. A `--disable-features` in your `args` replaces the profile's list, so add
`EventTimingIgnorePresentationTimeFromUnexpectedFrameSource` to it to keep the fix.
