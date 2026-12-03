---
"@usestrider/browser": patch
---

A `--remote-debugging-port` in a launch's `args` sets the port Firefox, and Chromium launched with a port instead of a pipe, listen on. Before, the launch's own `--remote-debugging-port=0` took precedence, and nothing listened on the caller's port. When another process already listens on that port, the launch fails with an error that names it.
