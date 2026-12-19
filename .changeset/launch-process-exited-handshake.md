---
"@usestrider/browser": patch
---

A launched Chromium or Firefox process that exits before or during the protocol handshake now fails with `BrowserError` (`ProcessExited`), including its exit code and standard error tail, instead of `ConnectionFailed` or `Deadline.Timeout`. Exit readiness also waits for process reaping within the remaining launch budget when standard error or transport pipes close ahead of `SIGCHLD`, preserves `ProcessExited` when a descendant holds standard error or transport descriptors open past the deadline, and reports `ProcessExited` when a WebSocket connection is refused after the launched browser has already exited. Attached connections and non-`connectionLost` protocol errors continue to report `ConnectionFailed`.
