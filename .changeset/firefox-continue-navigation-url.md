---
"@usestrider/browser": patch
---

Firefox now sends a navigation that a route continues with a new URL on to it, when the new URL keeps the request's scheme and host. Any other new URL on Firefox is still refused as `Unsupported` (`interception.continueUrl`, now `partial`), with a hint that says why: Firefox aborts a redirected subresource in the page, and crashes the page on a navigation to another site.
