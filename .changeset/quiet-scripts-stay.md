---
"@usestrider/browser": patch
---

A document opened while an init script, binding, WebSocket route, or clock change is being applied no longer misses the page's other init scripts on Chromium, or runs them twice on Firefox.
