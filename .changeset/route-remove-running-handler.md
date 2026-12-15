---
"@usestrider/browser": minor
---

Removing a route no longer interrupts a handler still running. `remove` stops the route matching new requests at once; a handler already deciding finishes within its budget and its decision applies, so a `Route.fallthrough` reaches the routes below, and the route's interception ends once those requests are decided. A handler interrupted because its route's scope closed now falls through to the routes below, with nothing logged, rather than continuing the request to the network past routes still in force.

Breaking: code that relied on `remove` to interrupt a running handler should close the route's scope instead.
