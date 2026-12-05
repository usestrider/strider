---
"@usestrider/browser": patch
---

A `next` that times out now says what it waited for: its `Timeout` hint, and so its message, starts with the event
and what the filter asked, such as `waited for a request whose URL matches "**/foo.css"`, noting when a `where`
predicate also had to accept it. Every event module's `next` describes its filter this way. Before, the hint was empty
unless an event the filter accepted came before the wait subscribed, or one was still being delivered at the deadline;
those still follow, after what it waited for. With a `where`, an event from before the wait is no longer called a
match: the hint says the filter accepted it and the predicate wasn't checked against it, since the predicate isn't run
at the deadline.
