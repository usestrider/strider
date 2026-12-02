---
"@usestrider/browser": patch
---

A worker or page that closes right after its last events no longer loses them. When a session ended before Strider had finished setting it up, as a dedicated worker that logs and calls `self.close()` at once can, its console messages, realms and other events were dropped, so a wait such as `ConsoleMessage.next` for one of them timed out.
