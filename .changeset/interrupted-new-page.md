---
"@usestrider/browser": patch
---

Interrupting `newPage`, `newContext`, or acquiring a virtual authenticator now ends it at once, instead of waiting for
the browser to make the page, context, or authenticator. What the browser goes on to make is closed, and the scope that
would have owned it waits for that as it closes, as it does for a creation that ran past its deadline. It waits up to
`Deadline.DefaultBudget` (30 seconds unless set); what the browser makes after that can stay open. Before, an
interrupted or timed-out `newPage` could leave its tab open after the scope had closed.
