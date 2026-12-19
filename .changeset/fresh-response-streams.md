---
"@usestrider/browser": patch
---

Restore incremental response streaming on Chromium after the last decoded response collection closes. Subsequent responses stop entering Chromium's durable buffer.
