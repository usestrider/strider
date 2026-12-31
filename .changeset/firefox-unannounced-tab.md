---
"@usestrider/browser": patch
---

On Firefox, a tab opened while a context's binding, WebSocket route, WebSocket observation, or clock change is being applied no longer misses it, so a removed binding no longer stays in such a tab. Where Firefox never announces a tab, the change waits for it once, up to the command timeout or the operation's deadline, and logs a warning.
