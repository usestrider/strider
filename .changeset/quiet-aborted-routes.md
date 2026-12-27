---
"@usestrider/browser": patch
---

A route's decision for a request the browser no longer holds, as when the page aborts it as it starts, is now dropped
silently. Strider no longer logs that the decision couldn't be applied and the request continues, publishes an
`AutoResolution` for it, or then sends a `continue` the browser refuses. A request no route decides still gets the
default, published as an `AutoResolution`. On stock WebKit, such a request also no longer keeps interception enabled
after the page's last route is removed.
