---
"@usestrider/browser": patch
---

The test `strider export test` writes now type-checks and runs when it reads a state file or launches Firefox. A test
that reads a state file had no `FileSystem` to read it with, and Firefox's layer had no `WebSocketConstructor`.
