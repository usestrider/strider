---
"@usestrider/browser": patch
---

On Chromium, `NetworkRequest.end` now reports the end of a request from a dedicated worker in a cross-site iframe when the server answers while the page is in the back/forward cache and the page is then restored. It used to time out. A request such a worker sends as the page is restored is now reported too. `page.back()` and `page.forward()` now first wait for Strider to finish attaching to the cross-site iframes of the page they go back or forward to, and to those iframes' workers.
