---
"@usestrider/browser": patch
---

On Chromium, a gesture of two or more clicks, or a drag, no longer fails with `The session ended: detached` when its first press removes, replaces, or navigates the cross-site iframe that got it. A drag that started elsewhere still fails the move into an iframe that goes away, and goes on. Moving the mouse from one cross-site iframe to another also no longer fails or times out when the one it leaves is removed, replaced, navigated, or crashes as the pointer leaves it. `dblclick` and the other actions complete once the target accepted the gesture, check again where no press was sent or another document stopped the only one sent, and otherwise fail, saying that whether the press landed is unknown; `page.mouse.click` completes once the press was answered. A gesture whose cross-site iframe crashes still fails, and no longer leaves the next pointer action to send the page a `mouseup` it saw no press for.
