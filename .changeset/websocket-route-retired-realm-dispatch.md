---
"@usestrider/browser": patch
---

Retiring a WebSocket-routed realm (for example during navigation or page closure) now marks the realm's state
synchronously with its close reason, skips queued connection-lock waiters after release or retirement, and closes the
routing scope before releasing shared installation handles during registration removal. In-flight handler commands,
queued lock waiters, and external operations on a retired realm now observe `TargetGone` with the realm's close reason
instead of logging or failing with `BackendFailure("Installation reference is unavailable")`.
