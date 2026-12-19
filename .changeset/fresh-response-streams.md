---
"@usestrider/browser": patch
---

Restore incremental response streaming on Chromium after the last subscription or recording that keeps response bodies closes. Subsequent responses stop entering Chromium's durable buffer.
