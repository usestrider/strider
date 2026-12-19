---
"@usestrider/browser": patch
---

Fix navigation timeouts and closures that could affect the wrong page when concurrent pages on stock WebKit share a document time origin. Strider now confirms each page's Automation handle with a temporary, non-enumerable window property. Page scripts can briefly observe the property during initial pairing.
