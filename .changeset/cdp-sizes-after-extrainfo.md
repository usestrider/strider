---
"@usestrider/browser": patch
---

On Chromium, a request whose load finished before the browser reported its response's raw headers now has its
transferred bytes in `NetworkRequest.sizes` and on its end, instead of none.
