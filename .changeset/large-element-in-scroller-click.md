---
"@usestrider/browser": patch
---

Locator actions can now recognize a large element painted inside its scroll container without waiting for a clipping
observation. Actions at an explicit position scroll the point into view before checking stability, avoiding an extra
stability pass when that scroll moves the target.
