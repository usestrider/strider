---
"@usestrider/browser": minor
---

Wait for the iframes around an element to stop moving, too, before an action or an element screenshot that waits for its element to be stable. A click in a sliding iframe went out at once and landed a few pixels off.

Breaking: an action in an iframe that never stops moving now times out, where it went ahead before. `checks: { stable: false }` skips the wait.
