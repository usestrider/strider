---
"@usestrider/browser": patch
---

A trace recording DOM snapshots no longer holds an action behind a navigation already under way. On Chromium, a
`goto` or other action started while the page was navigating to a new document waited for that navigation to
commit, because the snapshot taken before the action went unanswered until then. A frame's snapshot is now left
out once a navigation to a new document is under way in the frame or the page.
