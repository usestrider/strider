---
"@usestrider/browser": patch
---

Enforce each HAR and network trace recording's response body limit, including when another recording
collects larger bodies. Oversized responses keep their entries with the bodies omitted.
