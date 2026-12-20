---
"@usestrider/browser": patch
---

`Trace.record` now requires a finite, positive interval for polled screencasts. Invalid intervals fail with `TraceError` with reason `InvalidInput` before network collection or capture starts.
