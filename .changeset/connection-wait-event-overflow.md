---
"@usestrider/browser": minor
---

A `NetworkConnection.next` whose page script lost WebSocket reports (`observeWebSockets`) now fails at once, once it has
checked the connections that arrived before, with `Subscription.EventOverflow`, both when it was waiting and when it's
made later, instead of waiting until its deadline and failing with `Deadline.Timeout`. Its error type gains
`EventOverflow`, so handle it where you handle the wait's `Timeout`, for example with `Effect.catchTag("EventOverflow",
...)`. A filter that allows no script's WebSocket (`observedBy: "browser"` or `kind: "eventSource"`) is unaffected.

`EventOverflow` has a new required field, `lostBy`: `"consumer"` when a stream's consumer fell behind its buffer, and
`"source"` when the source of the events stopped reporting them. Pass it wherever you construct the error or decode
one you encoded before. The message follows it, so a bounded stream no longer blames its consumer for events the
source lost.
