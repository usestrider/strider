---
"@usestrider/browser": patch
---

Script-observed WebSocket connections and host-bridge messages opened during initial document load are no longer dropped
when a realm's `RealmAdded` fact is still held or pending delivery.

On Chromium, a document response waiting for `Network.responseReceivedExtraInfo` holds `DocumentCommitted` and
`RealmAdded` in `FactBuffer`, and inline script bindings could arrive and fire `HostBridge` before `RealmAdded` reached
the model, causing `NetworkConnection.next` to miss the connection. Both CDP and BiDi now park host-bridge captures
and messages until `RealmAdded` finishes in the sink (`FactBuffer.onDelivered`), raise the parked event bound to 4096
to match host-bridge admission capacity, and discard parked entries (releasing or disowning parked handles) if a held
or pending realm ends before delivery.
