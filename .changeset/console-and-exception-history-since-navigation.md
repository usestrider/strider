---
"@usestrider/browser": patch
---

Add `ConsoleMessage.clearHistory` and `UncaughtException.clearHistory`, which empty a page's or a context's log of
console messages or uncaught exceptions and reset its `dropped` count, leaving subscriptions and trace recordings as
they are; and a `sinceNavigation` setting for both modules' `history`, which reads only what came after the page's
main frame last loaded a new document.
