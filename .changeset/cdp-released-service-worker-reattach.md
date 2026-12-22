---
"@usestrider/browser": patch
---

On Chromium, an unregistered service worker that Strider let go of now ends even when a page's session attaches it again after Strider's browser-level session has detached. That late attach used to wait forever for an entry that had already ended. The worker stayed attached, so Chromium kept it running.
