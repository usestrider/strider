---
"@usestrider/browser": minor
---

Actions, reads, expectations, and page or frame evaluations now wait on every browser for any pending cross-document navigation in the target frame (or its ancestors, including the main frame) to end before running on the resulting document. On Firefox, calls issued while a cross-document navigation is pending now wait for the navigation to settle instead of reaching the outgoing document immediately. A child frame's navigation does not block the main frame or sibling frames, and same-document navigations do not cause waiting. When a deadline expires while waiting, `Deadline.Timeout` names the pending navigation's URL (redacted according to `Diagnostics.CurrentPreset`) and navigation id in `hint` and `message`, and expectations record that hint in `ExpectationFailed.history`.

On Chromium, guarded pointer actions now receive the guard's verdict directly through a utility-world binding event instead of treating any started cross-document navigation as confirmation that the gesture was accepted, so a gesture blocked during an unrelated navigation still checks again while a gesture that starts a slow navigation still returns once accepted.
