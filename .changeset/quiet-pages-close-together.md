---
"@usestrider/browser": patch
---

Closing a scope that owns several pages, in contexts it doesn't remove, no longer waits 30 s for each of them when the
browser has stopped answering. Once one page's release has stopped with the page still open for want of an answer, the scope still sends the other
pages' closes one after another, then waits for those pages all at once, each under a full
`Deadline.DefaultBudget`: about 60 s for any number of those pages, with the default budget. A finalizer added
between two of those pages may then run before the later page has ended.
