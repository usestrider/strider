---
"@usestrider/browser": patch
---

On Chromium, events emitted by dedicated workers and post-connect shared or service workers now fold in wire order instead of parking behind pending worker-gate setup replies. Previously, worker sessions stayed held in `control.sync` until every concurrent `workerGate` command replied, so post-resume worker events such as `Network.responseReceived` could sit unfolded while a reply on another session returned. Dedicated workers and post-connect shared and service workers now unhold their session immediately and run their gate in `Synced.after` (preserving `modelUnavailable` session teardown on non-interrupt gate failure, `watch` sequencing on already-running service workers, and `scriptLoaded` allocation before the session unholds), while connect-time service and shared workers still settle through `control.sync` before `connect` returns.
