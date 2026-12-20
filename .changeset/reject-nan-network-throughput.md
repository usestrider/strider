---
"@usestrider/browser": patch
---

Reject `NaN` download and upload rates with `InvalidInput` before applying network emulation. Zero remains a valid rate.
