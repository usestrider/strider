---
"@usestrider/browser": patch
---

Calling `remove` on an exposed binding or a WebSocket route from one of its handlers' finalizers no longer hangs, nor does every later `remove` and the closing of the page or browser. Called in the handler of a binding or a WebSocket route, `remove` now returns once the registration is gone, without waiting for the handlers to end. A finalizer of such a handler can also close the scope its registration was made in.
