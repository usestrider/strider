---
"@usestrider/browser": minor
---

Retiring a WebSocket-routed realm (for example during navigation or page closure) now marks the realm's state
synchronously with its close reason, skips queued connection-lock waiters so they exit quietly after release or
retirement, and closes the routing scope before releasing shared installation handles during registration removal.
In-flight commands and external operations (including `close`) on a retired realm now fail with `TargetGone` carrying
the realm's recorded close reason—preserving an announced reason even when a late adapter reply reports a generic
`RealmDestroyed`—instead of logging or failing with `BackendFailure("Installation reference is unavailable")` or
succeeding as a no-op. During registration removal, an adapter `TargetGone` reply for that realm now retires its
connections with that close reason instead of ending their event streams normally.
