---
"@usestrider/browser": patch
---

Require finite, non-negative download and upload rates for network emulation. An invalid rate fails with `InvalidInput` before applying the settings. Zero remains a valid rate.
