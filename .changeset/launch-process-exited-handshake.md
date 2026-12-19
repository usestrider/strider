---
"@usestrider/browser": patch
---

A Chromium or Firefox process that exits before it is ready now reports `ProcessExited` with its exit code, when available, and the last lines of standard error. If the browser refuses the WebSocket connection or the connection drops during the handshake, Strider waits up to the launch deadline to confirm whether the browser exited. If it cannot confirm an exit by then, it reports `ConnectionFailed` with the original connection error.
