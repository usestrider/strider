---
"@usestrider/browser": patch
---

On Chromium, a gesture of two or more clicks, or a drag, no longer fails with `The session ended: detached` when its first press removes, replaces, or navigates the cross-site iframe it is in. `dblclick` and the other actions complete once the target accepted the gesture, and check again otherwise; `page.mouse.click` completes once the press was answered.
