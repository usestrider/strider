---
"@usestrider/browser": patch
---

On a WebKit Strider launches, locators, `Expect` waits, and `selectOption` work on a page that deletes or replaces `Map`, `MutationObserver`, `Event`, `RegExp`, or another constructor Strider's queries create objects with. Strider now keeps each document's own constructors before the page's scripts run. Before, an `Expect` wait on a page without `MutationObserver` failed at once with `ReferenceError: Can't find variable: MutationObserver`, and a locator on a page without `Map` timed out. A popup is the exception: Strider can't keep a constructor its opener deletes or replaces in the same task that opens it.

On a WebKit Strider attaches to, deleting or replacing one of these globals no longer affects Strider's queries in a document once its first query there has run. One that was already missing fails only the queries that need it, with an error that names it, such as `The page has no Map`, including when an `Expect` wait comes to need it only after the page changes. One the page had already replaced is used as it is.

On either, `Expect` waits and actions no longer call an `addEventListener` or `removeEventListener` the page sets on its `window`.
