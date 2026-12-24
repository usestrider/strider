---
"@usestrider/browser": patch
---

On Chromium, the second session Strider attaches to keep a service worker's context's response bodies, answered after
the command timed out, is no longer taken for a new page.
