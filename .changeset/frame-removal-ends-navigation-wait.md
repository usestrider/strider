---
"@usestrider/browser": minor
---

`PageNavigation.next` with `frames: "all"` now fails with `TargetGone` (`FrameDetached`) when the frame whose
navigation it waits for is removed. Before, a wait for a navigation that hadn't committed never ended on Firefox and
failed with `NavigationFailed` on Chromium and WebKit, and a wait for a committed document's `load` succeeded.
`Frame.goto` now fails with `TargetGone` too on Chromium and WebKit when its frame is removed before the navigation
commits, instead of `NavigationFailed`.

This breaks a program that waited for a frame's `load` and relied on the wait succeeding when the frame was removed,
or that handled `NavigationFailed` for a removed frame: handle `TargetGone` with reason `FrameDetached` instead.
