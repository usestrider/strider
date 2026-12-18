---
"@usestrider/browser": patch
---

Script-observed WebSocket connections and host-bridge messages opened during initial document load are no longer dropped
when a realm's `RealmAdded` fact is still held or pending delivery.

On Chromium, a document response waiting for `Network.responseReceivedExtraInfo` holds `DocumentCommitted` and
`RealmAdded` in `FactBuffer`, and inline script bindings could arrive and fire `HostBridge` before `RealmAdded` reached
the model, causing `NetworkConnection.next` to miss the connection. Both CDP and BiDi now park host-bridge captures
and messages until `RealmAdded` finishes in the sink (`FactBuffer.onDelivered`), raise the parked event bound to 4096
to match host-bridge admission capacity, and discard parked entries (releasing or disowning parked handles) when a held
CDP realm is destroyed before delivery, a pending BiDi window realm ends before commit, or a bridge closes before
delivery or preload adoption (while an announced BiDi realm whose capture and end arrive in one preload replay still
replays its captures ahead of its end). On BiDi, parked and in-flight captures, messages, and realm-end notifications
drain in per-realm FIFO order; on CDP, parked captures flush ahead of parked binding calls and late captures arriving
during binding removal stay suppressed from page console messages.
