---
"@usestrider/browser": patch
---

An event stream's `TargetGone` and `EventOverflow` now carry the diagnostics of the operation reading the stream,
and a `next` wait's `TargetGone` carries the wait's own. Before, they named whatever operation ended or filled the
event channel, or the one that subscribed.

A `next` wait whose `where` predicate fails with an `EventOverflow` of its own now fails with it, instead of being
interrupted.

When a page script loses WebSocket reports, `NetworkConnection.stream` on the page or its context, where the filter
allows a script's WebSockets, fails with `EventOverflow` as documented. Before, a `NetworkConnection.next` waiting at
the time could make the loss itself throw, so a stream could miss the failure, and the observation ended. The wait
still ends by its deadline. A stream with an unbounded `Subscription.Capacity` now fails with it too:
`EventOverflow.bound` accepts any number, and for an infinite one the message says the source stopped reporting
events.
