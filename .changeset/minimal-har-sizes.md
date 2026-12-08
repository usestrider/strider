---
"@usestrider/browser": patch
---

A HAR recorded with `detail: "minimal"` leaves out sizes, as it does timings: request and response `bodySize` are -1, and `_transferSize` and `content.compression` are not written. A request with no body wrote a `bodySize` of 0 there, and responses their full sizes.
