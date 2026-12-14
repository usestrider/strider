---
"@usestrider/browser": patch
---

On a WebKit Strider launches, `Expect` waits and `selectOption` work on a page that deletes or replaces `MutationObserver`, `Event`, or another constructor Strider's queries use. Strider now keeps each document's own constructors before the page's scripts run. Before, such a wait failed at once with `ReferenceError: Can't find variable: MutationObserver`. On a WebKit it attaches to, a change the page makes after Strider's first query no longer matters either.
