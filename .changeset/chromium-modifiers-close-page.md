---
"@usestrider/browser": patch
---

On Chromium, a click or tap with `modifiers` whose own input closes its page now completes, as it does without them, instead of failing with `TargetGone`. A typed character that needs Shift, such as `A` in `pressSequentially`, is fixed too, with no `modifiers` given. A key press completes once its release has been sent, so one whose `keydown` closes the page can still fail.
