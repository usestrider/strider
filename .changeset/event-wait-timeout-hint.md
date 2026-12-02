---
"@usestrider/browser": patch
---

A `next` that times out now says what it waited for: its `Timeout` hint, and so its message, starts with the event
and what the filter asked, such as `waited for a request whose URL matches "**/foo.css"`, noting when a `where`
predicate also had to accept it. Before, the hint was empty unless a matching event came before the wait subscribed
or was still being delivered at the deadline; those still follow, after what it waited for. `NetworkRequest`,
`NetworkResponse`, `Popup`, and `ConsoleMessage` describe their filters; other event waits name their event.
