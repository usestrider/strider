---
"@usestrider/browser": patch
---

A locator handler registered with `noWaitAfter: true` now runs once per action attempt, or once per assertion,
rather than before every check. Before, a handler whose trigger stayed visible, such as one on `body`, ran again
before each check and discarded it, so an action whose target took more than one check to become ready never
reached its input and timed out. An action runs the handler again only when its last check before input found the
target not ready.

An expectation whose deadline passes while it waits for a locator handler's trigger to be hidden now names that
trigger in the new `ExpectationFailed.handlerTrigger` field, and its message says it was waiting for the trigger.
