---
"@usestrider/browser": patch
---

On Firefox, an evaluation running in an iframe that is removed fails with `TargetGone` whose reason is `FrameDetached` on the frame, where it could fail with `RealmDestroyed`. The same fault could report a frame's failed `goto` as something other than the frame's removal. A `goto` in a frame that fails to load, or is superseded or canceled, while the frame stays attached now waits for a parent frame that is busy running a script before it reports.
