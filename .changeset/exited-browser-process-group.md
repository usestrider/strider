---
"@usestrider/browser": patch
---

Closing a launched browser no longer waits up to 10 ms after it has exited. Strider now ends what is left of the
browser's process group itself and checks that the group is empty at 1 ms, backing off to 10 ms. Until now, the
process release checked only every 10 ms, so each close waited for processes that were already gone.
