---
"@usestrider/browser": patch
---

Calling `remove` on an exposed binding or a WebSocket route from one of its handlers' finalizers no longer hangs, nor does every later `remove` and the closing of the page or browser. Called in a handler, `remove` now returns once the registration is gone, without waiting for the handlers to end. A handler's finalizer can also close the scope its registration was made in.
