---
"@usestrider/browser": patch
---

An event stream's `TargetGone` and `EventOverflow` now carry the diagnostics of the operation reading the stream,
and a `next` wait's `TargetGone` carries the wait's own. Before, they named whatever operation ended or filled the
event channel, or the one that subscribed.

A `next` wait whose `where` predicate fails with an `EventOverflow` of its own now fails with it, instead of being
interrupted.

Losing a page script's WebSocket reports while a `NetworkConnection.next` waits now fails the page's connection
streams with `EventOverflow`, as documented, instead of ending the observation. The wait still ends by its deadline.
