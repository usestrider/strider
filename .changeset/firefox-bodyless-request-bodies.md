---
"@usestrider/browser": patch
---

On Firefox, a route reading a redirected request that sent no body now gets `None` even when the original request had a body.
